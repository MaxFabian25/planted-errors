import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect, Option, Schema } from "effect";
import {
  isFile,
  isUnder,
  message,
  PlantError,
  resolved,
  slashes,
} from "./files.ts";
import { isReadable, isScript, loaderOf } from "./generate.ts";

const gitWith = (
  input: Uint8Array | undefined,
  root: string,
  ...args: ReadonlyArray<string>
) => {
  const done = Bun.spawnSync(
    ["git", "-c", "core.quotePath=false", "-C", root, ...args],
    { stdin: input ?? "ignore", stdout: "pipe", stderr: "pipe" },
  );
  if (done.exitCode !== 0) {
    throw new Error(
      `git ${args[0] ?? ""} failed: ${done.stderr.toString().trim()}`,
    );
  }
  return done.stdout.toString();
};

const git = (root: string, ...args: ReadonlyArray<string>) =>
  gitWith(undefined, root, ...args);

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

const failure = (error: unknown) => new PlantError({ message: message(error) });
const attempt = <A>(run: () => A) => Effect.try({ try: run, catch: failure });

// The two ends of a range, as the IDs that its names lead to now. Every later call of Git gets these IDs, so a commit in
// the meantime changes nothing. One commit alone has no newer end, because it is compared with the files.
const endsOf = Effect.fnUntraced(function* (root: string, range: string) {
  const found = yield* attempt(() => git(root, "rev-parse", range, "--"));
  const ids = found.split("\n").filter((id) => id !== "" && id !== "--");
  const [newer = ""] = ids;
  if (ids.length === 1) return { older: newer, newer: undefined };
  // The newer end comes first, and a `^` stands before the commit that the changes start from.
  const older = ids.find((id) => id.startsWith("^"));
  if (older === undefined) {
    return yield* new PlantError({
      message: `The two ends of ${range} have no commit in common`,
    });
  }
  return { older: older.slice(1), newer };
});

// What Git stores for a file: its bytes, or for a symlink the path that it leads to. None when it can't be read.
export const contentOf = (file: string) =>
  Effect.option(
    Effect.try({
      try: () =>
        fs.lstatSync(file).isSymbolicLink()
          ? Buffer.from(fs.readlinkSync(file))
          : fs.readFileSync(file),
      catch: failure,
    }),
  );

// The ID that Git gives this content of a file. The one that Git expects saves a call of Git for each file that is as it
// was committed. Git may change others before it stores them, such as their line ends.
const idOf = (
  root: string,
  file: string,
  content: Uint8Array,
  expected: string,
) =>
  Effect.try({
    try: () => {
      const plain = createHash(expected.length === 40 ? "sha1" : "sha256")
        .update(`blob ${String(content.length)}\0`)
        .update(content)
        .digest("hex");
      return plain === expected
        ? plain
        : gitWith(
            content,
            root,
            "hash-object",
            "--stdin",
            `--path=${file}`,
          ).trim();
    },
    catch: failure,
  });

// The files of a diff with their newer mode and ID, from the output of `git diff --raw -z`.
const changedFiles = (raw: string) => {
  const parts = raw.split("\0");
  const found: Array<{ file: string; mode: string; id: string }> = [];
  for (let at = 0; at + 1 < parts.length; at += 2) {
    const [, mode = "", , id = "", status = ""] = (parts[at] ?? "").split(" ");
    if (/^[RC]/.test(status)) at += 1; // the older name comes first
    found.push({ file: parts[at + 1] ?? "", mode, id });
  }
  return found;
};

// A changed code file as it was read once. Its errors, its copies and its ID all have to come from this content.
export interface Code {
  readonly content: Buffer;
  readonly id: string;
}

// The files aren't those that the diff describes. Somebody may have changed or committed them since the tool began to
// read, so reading again can help.
export class Changed extends Schema.TaggedError<
  Changed,
  { readonly brand: unique symbol }
>()("Changed", { message: Schema.String }) {}

// What the diff does to the files under ROOT, which have to be those of its newer side.
export const readDiff = Effect.fnUntraced(function* (
  root: string,
  range: string,
) {
  if (range === "" || range.startsWith("-")) {
    return yield* new PlantError({ message: `"${range}" names no commits` });
  }
  const { older, newer } = yield* endsOf(root, range);
  const diff = (...options: ReadonlyArray<string>) =>
    attempt(() =>
      git(
        root,
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--find-renames",
        "--relative",
        ...options,
        older,
        ...(newer === undefined ? [] : [newer]),
        "--",
        ".",
      ),
    );
  const readLines = () =>
    diff(
      "--unified=0",
      "--inter-hunk-context=0",
      "--diff-filter=d",
      "--src-prefix=a/",
      "--dst-prefix=b/",
    );
  const patch = yield* readLines();
  const files = changedLines(patch);
  const binary = binaryFiles(yield* diff("--numstat", "-z", "--diff-filter=d"));
  const deleted: Array<string> = [];
  const code = new Map<string, Code>();
  const other: Array<string> = [];
  for (const { file, mode, id } of changedFiles(
    yield* diff("--raw", "-z", "--no-abbrev"),
  )) {
    if (mode === "000000") deleted.push(file);
    // Git's line for a symlink is the path that it leads to, and for a submodule its commit. Neither is code.
    if (!mode.startsWith("100")) files.delete(file);
    if (!isReadable(file) || !/^1[02]0/.test(mode)) continue;
    const content = yield* contentOf(path.join(root, file));
    if (Option.isNone(content)) {
      other.push(file);
      continue;
    }
    const found = yield* idOf(root, file, content.value, id);
    if (newer !== undefined && found !== id) other.push(file);
    code.set(file, { content: content.value, id: found });
  }
  if (other.length > 0) {
    return yield* new Changed({
      message:
        newer === undefined
          ? `These files went away while the tool read them: ${other.join(", ")}`
          : `These files differ from the newer end of ${range}, ${newer.slice(0, 12)}, so its line numbers don't fit them: ${other.join(", ")}. ` +
            "Check that commit out, or name only the older commit to include what isn't committed yet",
    });
  }
  // Here the lines come from the files themselves, which can change between two reads.
  if (newer === undefined && (yield* readLines()) !== patch) {
    return yield* new Changed({
      message: "The files changed while the tool read them",
    });
  }
  return { files, binary, deleted, code };
});

const TEST = /[._](?:test|spec)\.[cm]?[jt]sx?$/;
const BLOOD_TEST = /_tests?\.blood$/;
const TEST_FOLDER =
  /(?:^|\/)(?:__tests__|__mocks__|tests?|specs?|e2e|fixtures?|testdata)\//;
const GENERATED = /@generated|\bgenerated\b.*\b(?:do not|don't) edit\b/i;

// Why the tool plants nothing in a file, or none when it does.
export const reasonToSkip = (file: string, source: string) =>
  !isReadable(file)
    ? "no code in JavaScript, TypeScript or Blood"
    : TEST.test(file) || BLOOD_TEST.test(file) || TEST_FOLDER.test(file)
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
