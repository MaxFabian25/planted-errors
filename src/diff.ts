import * as fs from "node:fs";
import * as path from "node:path";
import { isFile, isUnder, resolved, slashes } from "./files.ts";
import { isScript, loaderOf } from "./generate.ts";

const git = (root: string, ...args: ReadonlyArray<string>) => {
  const done = Bun.spawnSync(
    ["git", "-c", "core.quotePath=false", "-C", root, ...args],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (done.exitCode !== 0) {
    throw new Error(
      `git ${args[0] ?? ""} failed: ${done.stderr.toString().trim()}`,
    );
  }
  return done.stdout.toString();
};

export const repositoryOf = (folder: string) =>
  git(folder, "rev-parse", "--show-toplevel").trim();

// The name in a header of a diff. Git ends one that holds a space with a tab, and writes one that holds a quotation mark,
// a backslash or a control character as a string of C.
const nameIn = (header: string) => {
  const name = header.replace(/\t$/, "");
  const quoted = /^"(.*)"$/.exec(name)?.[1];
  if (quoted === undefined) return name;
  const letters = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
  const named = new Map([...Object.entries(letters), ["v", "\v"]]);
  return quoted.replace(
    /\\(?:([0-7]{3})|(.))/g,
    (_, octal: string | undefined, letter: string) =>
      octal === undefined
        ? (named.get(letter) ?? letter)
        : String.fromCharCode(Number.parseInt(octal, 8)),
  );
};

export const headOf = (root: string) => git(root, "rev-parse", "HEAD").trim();

// The tracked files that differ from HEAD.
export const uncommitted = (root: string): ReadonlyArray<string> =>
  git(root, "diff", "--name-only", "-z", "--relative", "HEAD", "--", ".")
    .split("\0")
    .filter((file) => file !== "");

const HUNK = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/;

// What a diff does to a file that it keeps, with the line numbers of the newer side.
interface Change {
  readonly lines: Set<number>; // added or changed
  readonly lost: Array<number>; // each line that lines were only deleted after, or 0 for the start of the file
}

// The changes by file, from the output of `git diff --unified=0`.
export const changedLines = (diff: string) => {
  const files = new Map<string, Change>();
  let change: Change = { lines: new Set(), lost: [] };
  // The lines of the current hunk that are still to come. One of them can look like a header.
  let left = 0;
  for (const line of diff.split("\n")) {
    if (left > 0 && line.startsWith("+")) {
      left -= 1;
      continue;
    }
    const hunk = HUNK.exec(line);
    if (hunk) {
      const first = Number(hunk[1]);
      left = Number(hunk[2] ?? 1);
      for (let at = first; at < first + left; at += 1) change.lines.add(at);
      if (left === 0) change.lost.push(first);
    } else if (line.startsWith("+++ ")) {
      change = { lines: new Set(), lost: [] };
      files.set(nameIn(line.slice("+++ ".length)).slice("b/".length), change);
    }
  }
  return files;
};

// The files that Git shows no lines of, from the output of `git diff --numstat -z`. It gives a renamed file's two names
// after an empty one.
const binaryFiles = (numstat: string) => {
  const parts = numstat.split("\0");
  return parts.flatMap((part, at) => {
    if (!part.startsWith("-\t-\t")) return [];
    return part.slice("-\t-\t".length) || (parts[at + 2] ?? []);
  });
};

// What the diff does to the files under ROOT, which have to be those of its newer side.
export const readDiff = (root: string, range: string) => {
  if (range === "" || range.startsWith("-")) {
    throw new Error(`"${range}" names no commits`);
  }
  const [, newer] = /\.\.\.?([^.].*)?$/.exec(range) ?? [];
  const isRange = /\.\.\.?/.test(range);
  const diff = (...options: ReadonlyArray<string>) =>
    git(
      root,
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--find-renames",
      "--relative",
      ...options,
      range,
      "--",
      ".",
    );
  const files = changedLines(
    diff(
      "--unified=0",
      "--inter-hunk-context=0",
      "--diff-filter=d",
      "--src-prefix=a/",
      "--dst-prefix=b/",
    ),
  );
  const binary = binaryFiles(diff("--numstat", "-z", "--diff-filter=d"));
  const deleted = diff("--name-only", "-z", "--diff-filter=D")
    .split("\0")
    .filter((file) => file !== "");
  if (isRange && files.size > 0) {
    const other = git(
      root,
      "diff",
      "--name-only",
      "--relative",
      newer ?? "HEAD",
      "--",
      ...[...files.keys()].map((file) => `:(literal)${file}`),
    ).trim();
    if (other !== "") {
      throw new Error(
        `These files differ from ${newer ?? "HEAD"}, so its line numbers don't fit them: ${other.split("\n").join(", ")}. ` +
          "Check that commit out, or name only the older commit to include what isn't committed yet",
      );
    }
  }
  return { files, binary, deleted };
};

const TEST = /[._](?:test|spec)\.[cm]?[jt]sx?$/;
const TEST_FOLDER =
  /(?:^|\/)(?:__tests__|__mocks__|tests?|specs?|e2e|fixtures?|testdata)\//;
const GENERATED = /@generated|\bgenerated\b.*\b(?:do not|don't) edit\b/i;

// Why the tool plants nothing in a file, or none when it does.
export const reasonToSkip = (file: string, source: string) =>
  !isScript(file)
    ? "no JavaScript or TypeScript"
    : TEST.test(file) || TEST_FOLDER.test(file)
      ? "tests"
      : GENERATED.test(source.split("\n", 5).join("\n"))
        ? "generated"
        : undefined;

// The file that an import leads to, as a path from ROOT, or none for one outside ROOT or in an installed package.
const imported = (root: string, from: string, name: string) => {
  try {
    const found = fs.realpathSync(Bun.resolveSync(name, path.dirname(from)));
    const file = slashes(path.relative(root, found));
    return isUnder(found, root) && !file.split("/").includes("node_modules")
      ? file
      : undefined;
  } catch {
    return undefined; // a built-in module, or one that isn't installed
  }
};

const importsOf = (root: string, file: string, code: string) => {
  try {
    // scanImports is quicker, but refuses a file that starts with `#!`.
    return new Bun.Transpiler({ loader: loaderOf(file) })
      .scan(code)
      .imports.flatMap((found) => imported(root, file, found.path) ?? []);
  } catch {
    return []; // code that Bun can't read
  }
};

const stem = (file: string) =>
  path.basename(file).replace(/(?:[._](?:test|spec))?\.[^.]+$/, "");

export const MOST_TESTS = 3;

// Finds the test files for a source file: those that import it, directly or through other files, or that name it as a
// program to start. The ones that the diff changes come first, then those with its name, then the nearest ones.
export const testFinder = (root: string, changed: ReadonlySet<string>) => {
  const files = git(
    root,
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
  )
    .split("\0")
    .filter((file) => isScript(file) && isFile(path.join(root, file)));
  const importers = new Map<string, Set<string>>();
  const tests = new Map<string, string>();
  for (const file of files) {
    const full = path.join(root, file);
    const code = fs.readFileSync(full, "utf8");
    if (TEST.test(file)) tests.set(file, code);
    for (const target of importsOf(root, full, code)) {
      importers.set(target, (importers.get(target) ?? new Set()).add(file));
    }
  }
  // An import leads to the name on the disk. On a disk that ignores case, Git can hold another spelling of it.
  const onDisk = (file: string) =>
    slashes(path.relative(root, resolved(path.join(root, file))));
  return (source: string) => {
    const distance = new Map([[source, 0]]);
    for (const [file, steps] of distance) {
      for (const importer of importers.get(onDisk(file)) ?? []) {
        if (!distance.has(importer)) distance.set(importer, steps + 1);
      }
    }
    const base = path.basename(source).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const named = new RegExp(`["'\`/]${base}["'\`]`);
    const ranked = [...tests]
      .flatMap(([file, code]) => {
        const steps = named.test(code) ? 1 : distance.get(file);
        return steps === undefined ? [] : [{ file, steps }];
      })
      .map(({ file, steps }) => ({
        file,
        rank: [
          changed.has(file) ? 0 : 1,
          stem(file) === stem(source) ? 0 : 1,
          steps,
        ],
      }))
      .sort((a, b) => {
        const at = a.rank.findIndex((value, index) => value !== b.rank[index]);
        return at === -1
          ? a.file < b.file
            ? -1
            : 1
          : (a.rank[at] ?? 0) - (b.rank[at] ?? 0);
      });
    return {
      tests: ranked.slice(0, MOST_TESTS).map(({ file }) => file),
      others: Math.max(0, ranked.length - MOST_TESTS),
    };
  };
};
