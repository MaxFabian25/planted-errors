import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Layer, Option, Schema } from "effect";
import { groupMemory } from "../src/memory.ts";
import { recordingStdio, splitLines } from "../src/stdio.ts";
import { cloneSnapshot, estimate, Machine, main } from "../src/plant.ts";
import {
  cleanTemporaryFolders,
  createTemporaryFolder,
  LOCK_NAME,
  markOf,
  removeTemporaryFolder,
} from "../src/temporary.ts";

const REPO = path.resolve(import.meta.dirname, "..");
const SCRIPT = path.join(REPO, "src/plant.ts");
const BUNDLE = path.join(REPO, "dist/planted-errors.js");
// Windows has no sandbox that the tool knows. A test that follows what its runs leave outside their copies, such as a
// process or a file, needs to be out of the sandbox too.
const OUT = ["--no-sandbox"];
const usual = process.platform === "win32" ? OUT : [];
const unix = process.platform === "win32" ? test.skip : test;

const SOURCE =
  "export const double = (n: number) => n * 2;\nexport const label = (n: number) => `n=${n}`;\n";
const TEST =
  'import { expect, test } from "bun:test";\nimport { double } from "./value.ts";\n' +
  'test("doubles", () => {\n  expect(double(3)).toBe(6);\n});\ntest("runs", () => {});\n';
const CHECKS =
  'import * as fs from "node:fs";\nimport * as path from "node:path";\nimport { double, label } from "./value.ts";\n' +
  "const evidence = process.argv[2] ?? '';\nfs.mkdirSync(evidence);\n" +
  'console.log("ERROR: the fixture was slow to answer");\n' +
  "const checks: Array<[string, boolean, string]> = [\n" +
  '  ["doubles a number", double(3) === 6, `got ${double(3)}`],\n  ["labels", label(1) === "n=1", ""],\n' +
  '  ["takes its second argument", JSON.stringify(process.argv.slice(3)) === \'["--strict"]\', ""],\n' +
  '  ["its folder is outside the copy", path.relative(process.cwd(), path.resolve(evidence)).startsWith(".."), ""],\n];\n' +
  'for (const [name, passed, detail] of checks) console.log(`${passed ? "PASS" : "FAIL"}  ${name}` + (passed ? "" : `  ${detail}`));\n' +
  "process.exit(checks.every(([, passed]) => passed) ? 0 : 1);\n";
const TRIPLED = ["triples", "n * 2", "n * 3"];

let base = "";
let root = "";

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "plant-test-")));
  root = path.join(base, "project");
  fs.mkdirSync(path.join(root, "code"), { recursive: true });
  fs.writeFileSync(path.join(root, "code/value.ts"), SOURCE);
  fs.writeFileSync(path.join(root, "code/value.test.ts"), TEST);
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

const writePlants = (plants: unknown) => {
  const file = path.join(base, "plants.json");
  fs.rmSync(file, { force: true });
  if (plants !== null) {
    fs.writeFileSync(
      file,
      typeof plants === "string" ? plants : JSON.stringify(plants),
    );
  }
  return file;
};

// The caller's environment with these variables added. A caller that adds any lacks NO_COLOR, as a session that
// forces colour does. The variable that the vp of this suite sets goes, so that a test sees only what its own run sets.
const callerEnvironment = (added?: Record<string, string>) => {
  const environment: Record<string, string | undefined> = {
    ...process.env,
    ...added,
  };
  delete environment["NODE_PACKAGE_MANAGER"];
  if (added !== undefined) {
    delete environment["NO_COLOR"];
  }
  return environment;
};

// Runs the script as a caller does, on a plants file that holds this list, this text or, for null, on none.
const plant = (
  plants: unknown,
  rest: ReadonlyArray<string> = [],
  options: {
    test?: string;
    source?: string;
    script?: string;
    env?: Record<string, string>;
    cwd?: string;
    flags?: ReadonlyArray<string>;
  } = {},
) => {
  const file = writePlants(plants);
  const done = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      options.script ?? SCRIPT,
      ...usual,
      ...(options.flags ?? []),
      path.join(root, "code", options.source ?? "value.ts"),
      path.join(root, "code", options.test ?? "value.test.ts"),
      file,
      ...rest,
    ],
    {
      cwd: options.cwd ?? REPO,
      env: callerEnvironment(options.env),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  return {
    status: done.exitCode,
    lines: splitLines(done.stdout.toString()),
    error: done.stderr.toString(),
  };
};

// Runs main in this process on a stand-in machine, with stdout and stderr in one list in the order written.
const plantWith = async (
  plants: unknown,
  machine: Partial<Machine["Service"]>,
  options: {
    test?: string;
    source?: string;
    flags?: ReadonlyArray<string>;
    root?: string;
  } = {},
) => {
  const file = writePlants(plants);
  const stdio = recordingStdio();
  const layer = Layer.succeed(
    Machine,
    Machine.of({
      loadAverage: () => Option.some(0.5),
      cpuCount: () => 4,
      // Windows has no reader, and a test of its own covers what the tool says then.
      groupMemory: Option.orElseSome(groupMemory(), () => () => 0),
      limitSeconds: 1800,
      floorSeconds: 120,
      floorBytes: 2e9,
      environment: { ...process.env },
      ...machine,
    }),
  );
  const status = await Effect.runPromise(
    main(
      [
        ...usual,
        ...(options.flags ?? []),
        path.join(root, "code", options.source ?? "value.ts"),
        path.join(root, "code", options.test ?? "value.test.ts"),
        file,
        ...(options.root === undefined ? [] : [options.root]),
      ],
      { command: "bun other.mjs", whenBusy: "Ask the other program." },
    ).pipe(Effect.provide(Layer.merge(layer, stdio.layer))),
  );
  return { status, lines: splitLines(stdio.text()) };
};

// The command that runs the script on the project's value.ts with these plants.
const toolOn = (plants: unknown) => [
  process.execPath,
  "--no-env-file",
  SCRIPT,
  ...OUT,
  path.join(root, "code/value.ts"),
  path.join(root, "code/value.test.ts"),
  writePlants(plants),
];

// Code that starts another program, writes both process numbers to a file and then hangs. On Windows, where the tool ends
// only TEST itself, it starts none.
const hang = (file: string) => {
  const child =
    process.platform === "win32"
      ? "process.pid"
      : 'Bun.spawn(["sleep", "120"]).pid';
  return `await Bun.write(${JSON.stringify(file)}, \`\${process.pid} \${${child}}.\`);\nawait Bun.sleep(120_000);\n`;
};

const hanging = (file: string) =>
  TEST.replace('test("doubles", () =>', 'test("doubles", async () =>').replace(
    "  expect(",
    `${hang(file)}  expect(`,
  );

// The process numbers that `hang` wrote, once they are there. The file goes, so that the next run writes a new one.
const startedPids = async (file: string) => {
  let text = "";
  while (!text.endsWith(".")) {
    await Bun.sleep(20);
    text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  }
  fs.rmSync(file);
  return text.slice(0, -1).split(" ").map(Number);
};

// Whether a process ends within two seconds. A killed one stays listed until the system has collected it.
const ended = async (pid: number) => {
  for (let tries = 0; tries < 100; tries += 1) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await Bun.sleep(20);
  }
  return false;
};

describe("baseline coverage", () => {
  const empty = "No tests ran: ";

  test("Bun with forced colour still names the failing test", () => {
    const result = plant([TRIPLED], [], { env: { FORCE_COLOR: "1" } });
    expect([result.status, result.lines]).toEqual([
      0,
      [
        "CAUGHT triples: doubles [AssertionError] failed",
        "1 of 1 plants caught",
      ],
    ]);
  });

  test("Bun must execute a test, including when a filter matches nothing", () => {
    expect(plant([TRIPLED], ["--", "-t", "doubles"]).status).toBe(0);
    for (const [file, args] of [
      [TEST, ["--", "-t", "unmatched"]],
      [TEST, ["--", "-t", "unmatched", "--pass-with-no-tests"]],
      ["export const empty = true;", []],
      [TEST.replaceAll("test(", "test.skip("), []],
    ] as const) {
      fs.writeFileSync(path.join(root, "code/value.test.ts"), file);
      const result = plant([TRIPLED], args);
      expect([result.status, result.lines]).toEqual([2, []]);
      expect(result.error).toContain(empty);
    }
  });

  test("code that exits while it loads stops the run, and a plant that makes it exit is not missed", () => {
    const exits = ["exits", "n * 2;\n", "n * 2;\nprocess.exit(0);\n"];
    const planted = plant([exits]);
    expect([planted.status, planted.lines.length]).toEqual([1, 2]);
    expect(planted.lines[0]).toMatch(/^CRASHED exits: bun test ended early/u);
    fs.writeFileSync(
      path.join(root, "code/value.ts"),
      `${SOURCE}process.exit(0);\n`,
    );
    const result = plant([TRIPLED]);
    expect([result.status, result.lines]).toEqual([2, []]);
    expect(result.error).toContain(empty);
  });

  test("Bun preserves the failure when every selected test fails", () => {
    fs.writeFileSync(
      path.join(root, "code/value.ts"),
      SOURCE.replace("n * 2", "n * 4"),
    );
    const result = plant([TRIPLED], ["--", "-t", "doubles"]);
    expect([result.status, result.lines]).toEqual([2, []]);
    expect(result.error).toContain("(fail) doubles");
    expect(result.error).not.toContain(empty);
  });

  const lint = { source: ".ignored/value.ts", test: ".ignored/lint.ts" };
  const control = ["no-debugger", "n * 2", "{ debugger; return n * 2; }"];
  const cases = [TRIPLED, control];
  const flag = ["--lint-control=no-debugger"];
  const setup = (checker: string) => {
    const dir = path.join(root, "code/.ignored");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "value.ts"), SOURCE);
    fs.writeFileSync(path.join(dir, "lint.ts"), checker);
    fs.writeFileSync(path.join(dir, ".oxlintrc.json"), "{}");
  };

  test("a real lint control runs in a visible copy before scoring only the remaining plants", () => {
    setup(String.raw`
      import { basename } from "node:path";
      if (basename(process.cwd()).startsWith(".")) process.exit(0);
      const run = Bun.spawnSync([process.execPath, "--no-env-file", process.argv[2],
        "--format", "unix", "-c", ".oxlintrc.json", "-D", "no-debugger", "value.ts"], {timeout: 10000});
      if (/^value\.ts:.*eslint\(no-debugger\)/m.test(run.stdout.toString())) console.log("FAIL  no-debugger  value.ts");
      console.error(run.stderr.toString());
      process.exit(run.exitCode ?? 2);
    `);
    const result = plant(
      cases,
      [...flag, "--", path.join(REPO, "node_modules/oxlint/bin/oxlint")],
      lint,
    );
    expect([result.status, result.lines], result.error).toEqual([
      1,
      ["MISSED triples", "0 of 1 plants caught"],
    ]);
    expect(result.error).toContain("Verified lint control");
  });

  test("after the control, only an exit-one diagnostic on the tested path earns credit", () => {
    for (const [status, target] of [
      [2, "value.ts"],
      [1, "other.ts"],
      [1, "value.ts"],
    ] as const) {
      setup(`const source = await Bun.file("value.ts").text();
        if (source.includes("debugger")) {
          console.log("FAIL  no-debugger  value.ts"); process.exit(1);
        }
        if (source.includes("n * 3")) {
          console.log("FAIL  no-triples  ${target}"); process.exit(${String(status)});
        }`);
      const result = plant(cases, flag, lint);
      const caught = status === 1 && target === "value.ts";
      expect(result.error).toContain("Verified lint control");
      expect(result.error).not.toContain("printed nothing");
      expect(result.status).toBe(caught ? 0 : 1);
      expect(result.lines[0]).toMatch(
        caught ? /^CAUGHT triples/ : /^CRASHED triples/,
      );
      expect(result.lines[1]).toBe(
        caught ? "1 of 1 plants caught" : "0 of 1 plants caught",
      );
    }
  });

  test("a checker that has to be stopped earns no credit, whatever it printed", async () => {
    const hangsOn = (text: string) =>
      setup(`const source = await Bun.file("value.ts").text();
        if (source.includes("debugger")) console.log("FAIL  no-debugger  value.ts");
        if (source.includes("n * 3")) console.log("FAIL  no-triples  value.ts");
        if (source.includes("${text}")) await Bun.sleep(60_000);
        process.exit(source.includes("debugger") ? 1 : 0);`);
    hangsOn("n * 3");
    const machine = { limitSeconds: 3 };
    const options = { ...lint, flags: flag };
    const plants = await plantWith(cases, machine, options);
    expect([plants.status, plants.lines.slice(-2)]).toEqual([
      1,
      [
        "TIMED OUT triples: the run took more than 3 s, so it doesn't count as caught",
        "0 of 1 plants caught",
      ],
    ]);
    hangsOn("debugger");
    const probe = await plantWith(cases, machine, options);
    expect([probe.status, probe.lines.at(-1)]).toEqual([
      2,
      "The checker took more than 3 s.",
    ]);
  });

  test("a silent, misdirected or broken checker cannot earn a score", () => {
    for (const [status, message] of [
      [0, ""],
      [1, "FAIL  no-debugger  other.ts"],
      [1, "FAIL  wrong  value.ts"],
      [2, "FAIL  no-debugger  value.ts"],
      [1, "checker crashed"],
    ] as const) {
      setup(`if ((await Bun.file("value.ts").text()).includes("debugger")) {
        console.log(${JSON.stringify(message)}); process.exit(${String(status)}); }`);
      const result = plant(cases, flag, lint);
      expect([result.status, result.lines]).toEqual([2, []]);
      expect(result.error).toContain("Lint control failed");
      if (message) expect(result.error).toContain(message);
    }
    for (const invalid of [
      [control],
      [TRIPLED],
      [...cases, control],
      [TRIPLED, ["no-debugger", "missing", "new"]],
    ]) {
      expect(plant(invalid, flag, lint).status).toBe(2);
    }
  });
});

describe("plant figures", () => {
  test("the estimate multiplies the figures it prints", () => {
    expect(estimate(0.26, Option.some(0.14), 2, 3)).toBe(
      "The unchanged copy took 0.3 s, so 2 plants, and a last run if one is caught, should take about 0.9 s (1 more will not apply). " +
        "It used 0.1 CPU seconds, so they should use about 0.3.",
    );
    expect(estimate(0.26, Option.none(), 2, 2)).toBe(
      "The unchanged copy took 0.3 s, so 2 plants, and a last run if one is caught, should take about 0.9 s. " +
        "This system counts no CPU time of child processes.",
    );
    expect(estimate(3, Option.some(1), 0, 1)).toBe(
      "The unchanged copy took 3.0 s, so 0 plants should take about 0.0 s (1 more will not apply). " +
        "It used 1.0 CPU seconds, so they should use about 0.0.",
    );
  });
});

describe("scoring and copies", () => {
  test("each plant is caught, missed or not applied and the source stays as it was", () => {
    const run = plant([
      TRIPLED,
      ["relabels", "n=${n}", "N=${n}"],
      ["absent", "n * 4", "x"],
      ["twice", "export const", "const"],
      ["same", "n * 2", "n * 2"],
    ]);
    expect([run.status, run.lines], run.error).toEqual([
      1,
      [
        "CAUGHT triples: doubles [AssertionError] failed",
        "MISSED relabels",
        "NOT APPLIED absent: the text to replace occurs 0 times",
        "NOT APPLIED twice: the text to replace occurs 2 times",
        "NOT APPLIED same: the text to replace occurs 1 times and the plant changes nothing",
        "1 of 5 plants caught",
      ],
    ]);
    expect(fs.readFileSync(path.join(root, "code/value.ts"), "utf8")).toBe(
      SOURCE,
    );
  });

  test("a bun test run that also prints a FAIL line names only its failed tests", () => {
    fs.writeFileSync(
      path.join(root, "code/value.test.ts"),
      TEST.replace(
        "  expect(",
        '  console.log("FAIL  printed by the test");\n  expect(',
      ),
    );
    const run = plant([TRIPLED]);
    expect([run.status, run.lines]).toEqual([
      0,
      [
        "CAUGHT triples: doubles [AssertionError] failed",
        "1 of 1 plants caught",
      ],
    ]);
  });

  test("a run that fails without a failed test is crashed and not caught", () => {
    const hook = ["hook throws", "=> true", '=> { throw new Error("down"); }'];
    const hooks = (name: string) =>
      TEST.replace("{ expect, test }", `{ expect, ${name}, test }`).replace(
        "{ double }",
        "{ double, ready }",
      ) + `${name}(() => { ready(); });\n`;
    fs.writeFileSync(
      path.join(root, "code/value.ts"),
      `${SOURCE}export const ready = () => true;\n`,
    );
    for (const name of ["beforeAll", "afterAll"]) {
      for (const grouped of [false, true]) {
        const [imports = "", rest = ""] =
          hooks(name).split(/(?<=value\.ts";\n)/);
        fs.writeFileSync(
          path.join(root, "code/value.test.ts"),
          grouped
            ? `${imports.replace("test }", "describe, test }")}describe("orders", () => {\n${rest}});\n`
            : imports + rest,
        );
        const run = plant([hook, TRIPLED]);
        expect([run.status, run.lines.slice(1)], run.error).toEqual([
          1,
          [
            `CAUGHT triples: ${grouped ? "orders > " : ""}doubles [AssertionError] failed`,
            "1 of 2 plants caught",
          ],
        ]);
        expect(run.lines[0]).toMatch(
          /^CRASHED hook throws: no failed test was named/u,
        );
      }
    }
  });

  test("text that a passing test prints is no failed test, and a file that does not load fails none", () => {
    fs.writeFileSync(
      path.join(root, "code/value.ts"),
      `${SOURCE}export const end = () => {};\n`,
    );
    fs.writeFileSync(
      path.join(root, "code/value.test.ts"),
      TEST.replace("{ double }", "{ double, end }").replace(
        "  expect(",
        '  console.log("FAIL  a sample\\n(fail) a sample");\n  end();\n  expect(',
      ),
    );
    const run = plant([
      ["exits", "=> {}", "=> process.exit(1)"],
      [
        "prints another name and exits",
        "=> {}",
        '=> { console.log("(fail) another"); process.exit(1); }',
      ],
      ["does not load", "export const end", "const end"],
      ["is no code", "n * 2", "n * * 2"],
      TRIPLED,
    ]);
    expect([run.status, run.lines.slice(-2)], run.error).toEqual([
      1,
      [
        "CAUGHT triples: doubles [AssertionError] failed",
        "1 of 5 plants caught",
      ],
    ]);
    for (const line of run.lines.slice(0, 4)) {
      expect(line).toMatch(/^CRASHED /u);
    }
  });

  test("a caught line names three failed tests and counts the rest", () => {
    const names = ["a", "b", "c", "d", "e"];
    fs.writeFileSync(
      path.join(root, "code/value.test.ts"),
      TEST +
        names
          .map((name) => `test("${name}", () => expect(double(1)).toBe(2));\n`)
          .join(""),
    );
    const run = plant([TRIPLED]);
    expect([run.status, run.lines], run.error).toEqual([
      0,
      [
        "CAUGHT triples: doubles [AssertionError], a [AssertionError], b [AssertionError] and 3 more failed",
        "1 of 1 plants caught",
      ],
    ]);
  });

  test("a failing unchanged copy or a file outside the root stops before any plant", () => {
    const tripled = ["triples", "n * 5", "n * 3"];
    const outside = plant([tripled], [path.join(root, "code/missing")]);
    expect([outside.status, outside.lines]).toEqual([2, []]);
    expect(outside.error).toContain("is no file under");
    fs.writeFileSync(
      path.join(root, "code/value.ts"),
      SOURCE.replace("n * 2", "n * 5"),
    );
    const failing = plant([tripled]);
    expect([failing.status, failing.lines]).toEqual([2, []]);
    expect(failing.error).toContain("the unchanged copy fails");
    expect(failing.error).toContain("exited 1 and ended with:");
    expect(failing.error).toContain("Received: 15");
  });

  test("copies leave out .git unless kept, and a linked worktree cannot keep it", () => {
    if (Bun.which("git") === null) {
      return;
    }
    fs.writeFileSync(
      path.join(root, "code/value.test.ts"),
      TEST.replace(
        "  expect(",
        '  expect(Bun.spawnSync(["git", "ls-files", "code/value.ts"]).stdout.toString()).toBe("code/value.ts\\n");\n  expect(',
      ),
    );
    for (const args of [
      ["init", "-q"],
      ["add", "-A"],
    ]) {
      Bun.spawnSync(["git", "-C", root, ...args]);
    }
    const without = plant([TRIPLED], [root]);
    expect([without.status, without.lines]).toEqual([2, []]);
    expect(without.error).toContain("the unchanged copy fails");
    const kept = plant([TRIPLED], [root, "--keep-git"]);
    expect([kept.status, kept.lines], kept.error).toEqual([
      0,
      [
        "CAUGHT triples: doubles [AssertionError] failed",
        "1 of 1 plants caught",
      ],
    ]);
    const linked = path.join(base, "linked");
    fs.cpSync(path.join(root, "code"), path.join(linked, "code"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(linked, ".git"),
      `gitdir: ${path.join(root, ".git")}\n`,
    );
    root = linked;
    const refused = plant([TRIPLED], [linked, "--keep-git"]);
    expect([refused.status, refused.lines]).toEqual([2, []]);
    expect(refused.error).toContain("is a file, as in a linked worktree");
  });
});

describe("the folder and variables a test gets", () => {
  // A test that passes only with the project's own bunfig.toml, .env and fixture.
  const PROJECT_TEST = TEST.replace(
    "  expect(",
    '  expect([Reflect.get(globalThis, "loaded"), process.env["FACTOR"], require("node:fs").readFileSync("fixtures/six.txt", "utf8")]).toEqual(["yes", "2", "6"]);\n  expect(',
  );
  const project = (folder: string) => {
    for (const [file, text] of Object.entries({
      "bunfig.toml": '[test]\npreload = ["./setup.ts"]\n',
      "setup.ts": 'Reflect.set(globalThis, "loaded", "yes");\n',
      ".env": "FACTOR=2\n",
      "fixtures/six.txt": "6",
    })) {
      fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
      fs.writeFileSync(path.join(folder, file), text);
    }
    fs.writeFileSync(path.join(root, "code/value.test.ts"), PROJECT_TEST);
  };
  const caught = [
    0,
    ["CAUGHT triples: doubles [AssertionError] failed", "1 of 1 plants caught"],
  ];

  test("a test finds bunfig.toml, .env and fixtures in ROOT, from inside it or outside", () => {
    project(root);
    for (const cwd of [root, REPO]) {
      const run = plant([TRIPLED], [root], { cwd });
      expect([run.status, run.lines], run.error).toEqual(caught);
    }
  });

  test("a package in a workspace is tested from its own folder", () => {
    project(path.join(root, "code"));
    const run = plant([TRIPLED], [root], { cwd: path.join(root, "code") });
    expect([run.status, run.lines], run.error).toEqual(caught);
    expect(plant([TRIPLED], [root], { cwd: root }).status).toBe(2);
  });

  test("each name that bun test looks for runs as a bun test", () => {
    for (const name of ["a.spec.ts", "a_test.ts", "a_spec.ts"]) {
      fs.writeFileSync(path.join(root, "code", name), TEST);
      const run = plant([TRIPLED], [], { test: name });
      expect([run.status, run.lines], run.error).toEqual(caught);
    }
  });

  test("PWD is the folder the test runs in, also for a caller outside ROOT", () => {
    fs.writeFileSync(
      path.join(root, "code/value.test.ts"),
      TEST.replace(
        "  expect(",
        '  expect(require("node:fs").realpathSync(process.env["PWD"])).toBe(process.cwd());\n  expect(',
      ),
    );
    for (const cwd of [REPO, path.join(root, "code")]) {
      const run = plant([TRIPLED], [root], { cwd, env: { PWD: cwd } });
      expect([run.status, run.lines], run.error).toEqual(caught);
    }
  });

  test("a test that writes to a path from its variables leaves the original alone", () => {
    const notes = path.join(root, "notes.txt");
    const data = path.join(root, "code/data.txt");
    const outside = path.join(base, "outside.txt");
    for (const file of [notes, data, outside]) {
      fs.writeFileSync(file, "mine\n");
    }
    const link = path.join(base, "link");
    fs.symlinkSync(root, link);
    fs.writeFileSync(
      path.join(root, "code/value.test.ts"),
      'import * as fs from "node:fs";\n' +
        TEST.replace(
          "  expect(",
          '  for (const file of [`${process.env["PWD"]}/notes.txt`, `${process.env["npm_config_local_prefix"]}/notes.txt`, process.env["DATA"] ?? ""]) {\n' +
            '    expect(fs.readFileSync(file, "utf8")).toStartWith("mine");\n    fs.appendFileSync(file, "test\\n");\n  }\n' +
            '  fs.mkdirSync(process.env["NEW"] ?? "", { recursive: true });\n  expect(fs.existsSync("made/here")).toBe(true);\n' +
            '  expect(fs.readFileSync(process.env["FOLDER"] + "data.txt", "utf8")).toStartWith("mine\\ntest");\n' +
            `  expect(process.env["OUTSIDE"]).toBe(${JSON.stringify(outside)});\n  expect(`,
        ),
    );
    const run = plant([TRIPLED], [root], {
      cwd: root,
      env: {
        PWD: root,
        npm_config_local_prefix: root,
        DATA: data,
        NEW: path.join(link, "made/here"),
        FOLDER: path.join(root, "code/"),
        OUTSIDE: outside,
      },
    });
    expect([run.status, run.lines], run.error).toEqual(caught);
    expect(fs.existsSync(path.join(root, "made"))).toBe(false);
    for (const file of [notes, data]) {
      expect(fs.readFileSync(file, "utf8")).toBe("mine\n");
    }
  });

  test("and so does one in a ROOT that looks like a list or a virtual environment", () => {
    const listed = path.join(base, `a${path.delimiter}b`);
    fs.renameSync(root, listed);
    root = listed;
    const data = path.join(root, "code/data.txt");
    fs.writeFileSync(data, "mine");
    fs.writeFileSync(
      path.join(root, "code/value.test.ts"),
      TEST.replace(
        "  expect(",
        '  require("node:fs").writeFileSync(process.env["DATA"] ?? "", "test");\n  expect(',
      ),
    );
    const run = plant([TRIPLED], [root], { env: { DATA: data } });
    expect([run.status, run.lines], run.error).toEqual(caught);
    expect(fs.readFileSync(data, "utf8")).toBe("mine");

    const environment = path.join(base, "environment");
    fs.renameSync(root, environment);
    root = environment;
    fs.writeFileSync(path.join(root, "pyvenv.cfg"), "");
    const file = path.join(root, "code/data.txt");
    const again = plant([TRIPLED], [root], { env: { DATA: file } });
    expect([again.status, again.lines], again.error).toEqual(caught);
    expect(fs.readFileSync(file, "utf8")).toBe("mine");
  });

  test("a list of paths points into the copy, but not into a virtual environment that no copy holds", () => {
    const outside = path.join(base, "outside");
    const environments = [
      path.join(root, "env/bin"),
      path.join(root, ".venv/bin"),
    ];
    for (const folder of environments) {
      fs.mkdirSync(folder, { recursive: true });
    }
    fs.writeFileSync(path.join(root, "env/pyvenv.cfg"), "");
    const address = `sqlite:///${path.join(root, "data.db")}`;
    // `export PYTHONPATH=$PYTHONPATH:$PWD` makes a list that starts with an empty entry.
    for (const first of ["", "src", outside]) {
      const kept = [first, outside, ...environments];
      fs.writeFileSync(
        path.join(root, "code/value.test.ts"),
        TEST.replace(
          "  expect(",
          '  const folders = (process.env["FOLDERS"] ?? "").split(require("node:path").delimiter);\n' +
            '  expect(require("node:fs").realpathSync(folders.pop() ?? "")).toBe(require("node:path").resolve("code"));\n' +
            `  expect([folders, process.env["ACTIVE"], process.env["ADDRESS"]]).toEqual(${JSON.stringify([kept, path.join(root, "env"), address])});\n  expect(`,
        ),
      );
      const run = plant([TRIPLED], [root], {
        cwd: root,
        env: {
          FOLDERS: [...kept, path.join(root, "code")].join(path.delimiter),
          ACTIVE: path.join(root, "env"),
          ADDRESS: address,
        },
      });
      expect([run.status, run.lines], run.error).toEqual(caught);
    }
  });

  unix("a stopped run ends its test and leaves no copies behind", async () => {
    const tmp = path.join(base, "tmp");
    const started = path.join(base, "started");
    fs.mkdirSync(tmp);
    fs.writeFileSync(path.join(root, "code/value.test.ts"), hanging(started));
    for (const [signal, status] of [
      ["SIGINT", 130],
      ["SIGHUP", 129],
      ["SIGTERM", 143],
    ] as const) {
      const tool = Bun.spawn(toolOn([TRIPLED]), {
        env: { ...process.env, TMPDIR: tmp },
        stdout: "ignore",
        stderr: "ignore",
      });
      const pids = await startedPids(started);
      expect(fs.readdirSync(tmp).length).toBeGreaterThan(0);
      tool.kill(signal);
      expect(await tool.exited).toBe(status);
      expect(fs.readdirSync(tmp)).toEqual([]);
      for (const pid of pids) {
        expect(await ended(pid)).toBe(true);
      }
    }
  });

  unix(
    "a run that is stopped while it copies the project leaves nothing behind",
    async () => {
      const tmp = path.join(base, "tmp");
      fs.mkdirSync(tmp);
      for (let index = 0; index < 2000; index += 1) {
        fs.writeFileSync(path.join(root, "code", `${String(index)}.txt`), "");
      }
      const tool = Bun.spawn(toolOn([TRIPLED]), {
        env: { ...process.env, TMPDIR: tmp },
        stdout: "ignore",
        stderr: "ignore",
      });
      while (fs.readdirSync(tmp).length === 0) await Bun.sleep(1);
      tool.kill("SIGINT");
      expect(await tool.exited).toBe(130);
      expect(fs.readdirSync(tmp)).toEqual([]);
    },
  );

  unix(
    "two quick presses of Ctrl-C in a terminal delete the copies and print no result",
    async () => {
      const tmp = path.join(base, "tmp");
      const started = path.join(base, "started");
      fs.mkdirSync(tmp);
      fs.writeFileSync(path.join(root, "code/value.test.ts"), hanging(started));
      // Enough files that the second press comes while the tool deletes them.
      fs.mkdirSync(path.join(root, "code/many"));
      for (let index = 0; index < 3000; index += 1) {
        fs.writeFileSync(path.join(root, "code/many", `${String(index)}`), "");
      }
      let shown = "";
      const tool = Bun.spawn(toolOn([TRIPLED]), {
        env: { ...process.env, TMPDIR: tmp },
        terminal: {
          data: (_terminal, data) => {
            shown += new TextDecoder().decode(data);
          },
        },
      });
      await startedPids(started);
      tool.terminal?.write("\x03");
      await Bun.sleep(40);
      tool.terminal?.write("\x03");
      expect(await tool.exited).toBe(130);
      expect(fs.readdirSync(tmp)).toEqual([]);
      expect(shown).not.toMatch(/CRASHED|the unchanged copy fails/);
    },
  );

  unix("a read-only folder that a test leaves behind is deleted", () => {
    const tmp = path.join(base, "tmp");
    fs.mkdirSync(tmp);
    fs.writeFileSync(
      path.join(root, "code/value.test.ts"),
      TEST.replace(
        "  expect(",
        '  const fs = require("node:fs");\n  fs.mkdirSync("locked/inner", { recursive: true });\n' +
          '  fs.chmodSync("locked/inner", 0);\n  fs.chmodSync("locked", 0o500);\n  expect(',
      ),
    );
    const run = plant([TRIPLED], [], { env: { TMPDIR: tmp } });
    expect([run.status, run.lines], run.error).toEqual(caught);
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  unix(
    "a copy that can't be deleted is named and the result still counts",
    () => {
      const tmp = path.join(base, "tmp");
      fs.mkdirSync(tmp);
      const locks = [
        "locks the temporary folder",
        "n * 2;\n",
        `n * 2;\nrequire("node:fs").chmodSync(${JSON.stringify(tmp)}, 0o500);\n`,
      ];
      const run = plant([locks], [], {
        env: { TMPDIR: tmp },
        flags: OUT,
      });
      fs.chmodSync(tmp, 0o700);
      expect([run.status, run.lines], run.error).toEqual([
        1,
        ["MISSED locks the temporary folder", "0 of 1 plants caught"],
      ]);
      const left = fs.readdirSync(tmp);
      expect(left).toHaveLength(2);
      for (const folder of left) {
        expect(run.error).toContain(
          `The tool couldn't delete ${path.join(tmp, folder)}: `,
        );
      }
    },
  );

  test("the next start removes folders that a SIGKILLed run left behind and says so in one line", async () => {
    const tmp = path.join(base, "tmp");
    const started = path.join(base, "started");
    fs.mkdirSync(tmp);
    const tmpEnv = { TMPDIR: tmp, TEMP: tmp, TMP: tmp };

    // 1. Killed during the first copy.
    const many = path.join(root, "many");
    fs.mkdirSync(many);
    for (let index = 0; index < 8000; index += 1) {
      fs.writeFileSync(path.join(many, `${String(index)}.txt`), "x");
    }
    const copying = Bun.spawn([...toolOn([TRIPLED]), root], {
      env: callerEnvironment(tmpEnv),
      stdout: "ignore",
      stderr: "ignore",
    });
    // Wait until the first copy has actually started writing files into the snapshot.
    while (
      copying.exitCode === null &&
      !fs.readdirSync(tmp).some((name) => {
        if (!name.startsWith("plant-snapshot-")) return false;
        const copiedMany = path.join(tmp, name, "root/many");
        return (
          fs.existsSync(copiedMany) && fs.readdirSync(copiedMany).length > 0
        );
      })
    ) {
      await Bun.sleep(5);
    }
    expect(copying.exitCode).toBeNull();
    copying.kill("SIGKILL");
    await copying.exited;
    expect(
      fs.readdirSync(tmp).some((name) => name.startsWith("plant-snapshot-")),
    ).toBe(true);
    fs.rmSync(many, { recursive: true, force: true });

    const afterCopyKill = plant([TRIPLED], [], { env: tmpEnv, flags: OUT });
    expect(
      [afterCopyKill.status, afterCopyKill.lines],
      afterCopyKill.error,
    ).toEqual(caught);
    expect(afterCopyKill.error).toContain(
      "Removed 1 temporary folder left behind by earlier runs.\n",
    );
    expect(fs.readdirSync(tmp)).toEqual([]);

    // 2. Killed while a test runs, including a permissionless *.work subfolder.
    fs.writeFileSync(path.join(root, "code/value.test.ts"), hanging(started));
    const running = Bun.spawn(toolOn([TRIPLED]), {
      env: callerEnvironment(tmpEnv),
      stdout: "ignore",
      stderr: "ignore",
    });
    const pids = await startedPids(started);
    running.kill("SIGKILL");
    await running.exited;
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already exited
      }
      await ended(pid);
    }
    const leftRunning = fs.readdirSync(tmp);
    const runFolder = leftRunning.find(
      (name) =>
        name.startsWith("plant-") && !name.startsWith("plant-snapshot-"),
    );
    expect(runFolder).toBeDefined();
    expect(leftRunning.some((name) => name.startsWith("plant-snapshot-"))).toBe(
      true,
    );
    if (process.platform !== "win32" && runFolder !== undefined) {
      const workDir = path.join(tmp, runFolder, "code.work/work/nested");
      fs.mkdirSync(workDir, { recursive: true });
      fs.chmodSync(workDir, 0);
      fs.chmodSync(path.dirname(workDir), 0);
    }

    fs.writeFileSync(path.join(root, "code/value.test.ts"), TEST);
    const afterTestKill = plant([TRIPLED], [], { env: tmpEnv, flags: OUT });
    expect(
      [afterTestKill.status, afterTestKill.lines],
      afterTestKill.error,
    ).toEqual(caught);
    expect(afterTestKill.error).toContain(
      "Removed 2 temporary folders left behind by earlier runs.\n",
    );
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  test("cleanup keeps a live run's folders, unmarked folders, and symlinks", async () => {
    const tmp = path.join(base, "tmp");
    const started = path.join(base, "started");
    fs.mkdirSync(tmp);
    const tmpEnv = { TMPDIR: tmp, TEMP: tmp, TMP: tmp };

    const unmarked = path.join(tmp, "plant-unmarked-123");
    fs.mkdirSync(unmarked);
    fs.writeFileSync(path.join(unmarked, "keep.txt"), "stay\n");

    const wrongMark = path.join(tmp, "plant-wrong-mark");
    fs.mkdirSync(wrongMark);
    fs.writeFileSync(
      path.join(wrongMark, ".planted-errors-lock"),
      "not ours\n",
    );
    fs.writeFileSync(path.join(wrongMark, "keep.txt"), "stay\n");

    // Each link leads to a mark that would fit, so that only the link itself keeps the folder.
    const outside = path.join(base, "outside");
    const linkFolder = path.join(tmp, "plant-symlink-dir");
    const linkLockDir = path.join(tmp, "plant-symlink-lock");
    if (process.platform !== "win32") {
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, "keep.txt"), "stay\n");
      fs.symlinkSync(outside, linkFolder);
      fs.writeFileSync(path.join(outside, LOCK_NAME), markOf(linkFolder));

      fs.mkdirSync(linkLockDir);
      const outsideMark = path.join(base, "outside-mark");
      fs.writeFileSync(outsideMark, markOf(linkLockDir));
      fs.symlinkSync(outsideMark, path.join(linkLockDir, LOCK_NAME));
      fs.writeFileSync(path.join(linkLockDir, "keep.txt"), "stay\n");
    }

    fs.writeFileSync(path.join(root, "code/value.test.ts"), hanging(started));
    const live = Bun.spawn(toolOn([TRIPLED]), {
      env: callerEnvironment(tmpEnv),
      stdout: "ignore",
      stderr: "ignore",
    });
    const pids = await startedPids(started);
    try {
      const liveFolders = fs
        .readdirSync(tmp)
        .filter(
          (name) =>
            name.startsWith("plant-") &&
            name !== "plant-unmarked-123" &&
            name !== "plant-wrong-mark" &&
            name !== "plant-symlink-dir" &&
            name !== "plant-symlink-lock",
        );
      expect(liveFolders.length).toBeGreaterThanOrEqual(2);

      // The live run already copied its snapshot, so a second run can run with normal TEST.
      fs.writeFileSync(path.join(root, "code/value.test.ts"), TEST);
      const second = plant([TRIPLED], [], { env: tmpEnv, flags: OUT });
      expect([second.status, second.lines], second.error).toEqual(caught);
      expect(second.error).not.toContain("Removed ");

      for (const folder of liveFolders) {
        expect(fs.existsSync(path.join(tmp, folder))).toBe(true);
      }
      expect(fs.existsSync(path.join(unmarked, "keep.txt"))).toBe(true);
      expect(fs.existsSync(path.join(wrongMark, "keep.txt"))).toBe(true);
      if (process.platform !== "win32") {
        expect(fs.lstatSync(linkFolder).isSymbolicLink()).toBe(true);
        expect(fs.existsSync(path.join(outside, "keep.txt"))).toBe(true);
        expect(fs.existsSync(path.join(linkLockDir, "keep.txt"))).toBe(true);
      }
    } finally {
      live.kill(process.platform === "win32" ? "SIGKILL" : "SIGINT");
      await live.exited;
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already exited
        }
        await ended(pid);
      }
    }
  });

  unix(
    "a run stopped with SIGTERM during a large copy ends soon and leaves nothing behind",
    async () => {
      const tmp = path.join(base, "tmp");
      fs.mkdirSync(tmp);
      const many = path.join(root, "many");
      fs.mkdirSync(many);
      for (let index = 0; index < 15000; index += 1) {
        fs.writeFileSync(path.join(many, `${String(index)}.txt`), "x");
      }
      const tool = Bun.spawn([...toolOn([TRIPLED]), root], {
        env: callerEnvironment({ TMPDIR: tmp }),
        stdout: "ignore",
        stderr: "ignore",
      });
      // Wait until copyTree is actively copying the large directory.
      while (
        tool.exitCode === null &&
        !fs.readdirSync(tmp).some((name) => {
          if (!name.startsWith("plant-snapshot-")) return false;
          const copiedMany = path.join(tmp, name, "root/many");
          return (
            fs.existsSync(copiedMany) && fs.readdirSync(copiedMany).length > 0
          );
        })
      ) {
        await Bun.sleep(5);
      }
      expect(tool.exitCode).toBeNull();
      const sentAt = performance.now();
      tool.kill("SIGTERM");
      expect(await tool.exited).toBe(143);
      const elapsedMs = performance.now() - sentAt;
      expect(elapsedMs).toBeLessThan(2000);
      expect(fs.readdirSync(tmp)).toEqual([]);
    },
  );

  unix(
    "cleanup leaves a marked folder owned by another user alone and removes unlocked sandbox folders",
    async () => {
      const tmp = path.join(base, "tmp");
      fs.mkdirSync(tmp);
      const dead = await Effect.runPromise(
        createTemporaryFolder("plant-sandbox-", tmp),
      );
      dead.close();
      fs.chmodSync(path.join(dead.path, LOCK_NAME), 0o400);

      const otherUid = (process.getuid?.() ?? 0) + 1;
      const skipped = await Effect.runPromise(
        cleanTemporaryFolders({ baseDir: tmp, currentUid: otherUid }),
      );
      expect(skipped).toEqual({ removed: 0, kept: [], failures: [] });
      expect(fs.existsSync(dead.path)).toBe(true);

      const clean = cleanTemporaryFolders({ baseDir: tmp });
      const cleaned = await Effect.runPromise(clean);
      expect(cleaned).toEqual({ removed: 1, kept: [], failures: [] });
      expect(fs.readdirSync(tmp)).toEqual([]);

      const again = await Effect.runPromise(clean);
      expect(again).toEqual({ removed: 0, kept: [], failures: [] });
    },
  );

  unix(
    "a folder that a program still writes to keeps its mark, so that a later start deletes it",
    async () => {
      const tmp = path.join(base, "tmp");
      fs.mkdirSync(tmp);
      const folder = await Effect.runPromise(
        createTemporaryFolder("plant-", tmp),
      );
      // Stands in for a write between the last deleted file and the folder itself.
      const removing = spyOn(fs, "rmdirSync").mockImplementation(() => {
        throw new Error("ENOTEMPTY");
      });
      try {
        const removed = await Effect.runPromiseExit(
          removeTemporaryFolder(folder),
        );
        expect(removed._tag).toBe("Failure");
        expect(removing).toHaveBeenCalledTimes(1);
      } finally {
        removing.mockRestore();
      }
      expect(
        await Effect.runPromise(cleanTemporaryFolders({ baseDir: tmp })),
      ).toEqual({ removed: 1, kept: [], failures: [] });
      expect(fs.readdirSync(tmp)).toEqual([]);
    },
  );

  // A folder as a killed run leaves it, with a mark whose lock is free.
  const leftover = async (tmp: string) => {
    const dead = await Effect.runPromise(
      createTemporaryFolder("plant-snapshot-", tmp),
    );
    dead.close();
    fs.mkdirSync(path.join(dead.path, "root"));
    return dead.path;
  };

  test("a start keeps the leftover folders that it uses, for good, and removes the others", async () => {
    const tmp = path.join(base, "tmp");
    fs.mkdirSync(tmp);
    const env = callerEnvironment({ TMPDIR: tmp, TEMP: tmp, TMP: tmp });
    const elsewhere = path.join(base, "elsewhere");
    fs.mkdirSync(elsewhere);
    const project = {
      source: path.join(root, "code/value.ts"),
      test: path.join(root, "code/value.test.ts"),
      plants: writePlants([TRIPLED]),
    };
    const start = (
      cwd: string,
      { source, test: testFile, plants }: typeof project,
      rest: ReadonlyArray<string> = [],
      added: Record<string, string> = {},
    ) => {
      const done = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          SCRIPT,
          ...OUT,
          source,
          testFile,
          plants,
          ...rest,
        ],
        { cwd, env: { ...env, ...added }, stdout: "pipe", stderr: "pipe" },
      );
      return {
        outcome: [done.exitCode, splitLines(done.stdout.toString())],
        error: done.stderr.toString(),
      };
    };
    const uses: ReadonlyArray<
      readonly [string, (folder: string) => ReturnType<typeof start>]
    > = [
      [
        "ROOT and the current folder",
        (folder) => {
          const inside = path.join(folder, "root");
          fs.cpSync(root, inside, { recursive: true });
          return start(
            inside,
            {
              ...project,
              source: "code/value.ts",
              test: "code/value.test.ts",
            },
            [inside],
          );
        },
      ],
      [
        "PLANTS_JSON",
        (folder) => {
          const plants = path.join(folder, "plants.json");
          fs.copyFileSync(project.plants, plants);
          return start(REPO, { ...project, plants });
        },
      ],
      ["the current folder", (folder) => start(folder, project)],
      [
        "an argument of TEST",
        (folder) =>
          start(REPO, project, ["--", `--env-file=${path.join(folder, "x")}`]),
      ],
      [
        "a variable",
        (folder) => start(REPO, project, [], { NODE_PATH: folder }),
      ],
    ];
    for (const [name, use] of uses) {
      const used = await leftover(tmp);
      const other = await leftover(tmp);
      const run = use(used);
      expect(fs.existsSync(path.join(used, "root")), name).toBe(true);
      expect(run.outcome, `${name}: ${run.error}`).toEqual(caught);
      expect(fs.existsSync(other), name).toBe(false);
      expect(run.error).toContain(
        "Removed 1 temporary folder left behind by earlier runs.\n",
      );
      expect(run.error).toContain(`The tool keeps ${used}, `);
    }
    expect(fs.readdirSync(tmp)).toHaveLength(uses.length);
    const later = start(elsewhere, project);
    expect(later.outcome, later.error).toEqual(caught);
    expect(later.error).not.toContain("Removed ");
    expect(fs.readdirSync(tmp)).toHaveLength(uses.length);
  });

  test("cleanup keeps a leftover folder that somebody copied, moved or put back", async () => {
    const tmp = path.join(base, "tmp");
    const other = path.join(base, "other-tmp");
    fs.mkdirSync(tmp);
    fs.mkdirSync(other);
    const copy = (from: string, to: string) => {
      fs.cpSync(from, to, { recursive: true });
    };
    const original = await leftover(tmp);
    copy(original, path.join(tmp, "plant-saved"));
    copy(original, path.join(other, path.basename(original)));
    const moved = await leftover(tmp);
    fs.renameSync(moved, path.join(tmp, "plant-moved"));
    // A copy in the place of the original, which itself has moved on.
    copy(path.join(tmp, "plant-moved"), moved);

    expect(
      await Effect.runPromise(cleanTemporaryFolders({ baseDir: tmp })),
    ).toEqual({ removed: 1, kept: [], failures: [] });
    expect(
      await Effect.runPromise(cleanTemporaryFolders({ baseDir: other })),
    ).toEqual({ removed: 0, kept: [], failures: [] });
    expect(fs.readdirSync(tmp).toSorted()).toEqual(
      ["plant-moved", "plant-saved", path.basename(moved)].toSorted(),
    );
    expect(fs.readdirSync(other)).toEqual([path.basename(original)]);
  });

  unix(
    "a start keeps a leftover folder that a link leads through",
    async () => {
      const tmp = path.join(base, "tmp");
      fs.mkdirSync(tmp);
      // An interpreter in a leftover environment is a link to a program elsewhere.
      const used = await leftover(tmp);
      const python = path.join(used, "root/python");
      fs.symlinkSync(process.execPath, python);
      const shortcut = path.join(base, "shortcut");
      fs.symlinkSync(path.join(used, "root"), shortcut);
      // One outside the folder that this start cleans, because another start can clean that.
      const far = await leftover(base);

      expect(
        await Effect.runPromise(
          cleanTemporaryFolders({
            baseDir: tmp,
            used: [path.join(shortcut, "python"), path.join(far, "root")],
          }),
        ),
      ).toEqual({ removed: 0, kept: [used, far], failures: [] });
      expect(
        await Effect.runPromise(cleanTemporaryFolders({ baseDir: tmp })),
      ).toEqual({ removed: 0, kept: [], failures: [] });
      expect(fs.existsSync(python)).toBe(true);
    },
  );

  unix(
    "a start keeps a read-only leftover folder that it uses and restores its permissions",
    async () => {
      const tmp = path.join(base, "tmp");
      fs.mkdirSync(tmp);
      const used = await leftover(tmp);
      const inside = path.join(used, "root");
      fs.cpSync(root, inside, { recursive: true });
      fs.chmodSync(used, 0o500);
      try {
        const tmpEnv = { TMPDIR: tmp, TEMP: tmp, TMP: tmp };
        const first = Bun.spawnSync(
          [
            process.execPath,
            "--no-env-file",
            SCRIPT,
            ...OUT,
            "code/value.ts",
            "code/value.test.ts",
            writePlants([TRIPLED]),
            inside,
          ],
          {
            cwd: inside,
            env: callerEnvironment(tmpEnv),
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        expect(
          [first.exitCode, splitLines(first.stdout.toString())],
          first.stderr.toString(),
        ).toEqual(caught);
        expect(first.stderr.toString()).toContain(`The tool keeps ${used}, `);
        expect(first.stderr.toString()).not.toContain(
          "The tool couldn't delete",
        );
        expect(fs.lstatSync(used).mode & 0o777).toBe(0o500);

        const second = plant([TRIPLED], [], { env: tmpEnv, flags: OUT });
        expect([second.status, second.lines], second.error).toEqual(caught);
        expect(second.error).not.toContain("Removed ");
        expect(fs.existsSync(path.join(inside, "code/value.ts"))).toBe(true);
      } finally {
        if (fs.existsSync(used)) fs.chmodSync(used, 0o700);
      }
    },
  );

  unix(
    "a start keeps a leftover folder behind a symlink chain or a dangling symlink",
    async () => {
      const tmp = path.join(base, "tmp");
      fs.mkdirSync(tmp);
      const chained = await leftover(tmp);
      const python = path.join(chained, "root/python");
      fs.symlinkSync(process.execPath, python);
      const myPython = path.join(base, "my-python");
      fs.symlinkSync(python, myPython);

      const dangled = await leftover(tmp);
      const outLink = path.join(base, "out");
      fs.symlinkSync(path.join(dangled, "root/future-file.txt"), outLink);

      const loopA = path.join(base, "loop-a");
      const loopB = path.join(base, "loop-b");
      fs.symlinkSync(loopB, loopA);
      fs.symlinkSync(loopA, loopB);

      const first = await Effect.runPromise(
        cleanTemporaryFolders({
          baseDir: tmp,
          used: [myPython, outLink, loopA],
        }),
      );
      expect(first.removed).toBe(0);
      expect(first.kept.toSorted()).toEqual([chained, dangled].toSorted());
      expect(first.failures).toEqual([]);
      expect(
        await Effect.runPromise(cleanTemporaryFolders({ baseDir: tmp })),
      ).toEqual({ removed: 0, kept: [], failures: [] });
      expect(fs.existsSync(python)).toBe(true);
      expect(fs.existsSync(path.join(dangled, "root"))).toBe(true);
    },
  );

  unix(
    "a start stopped with SIGTERM while it cleans ends soon, and the next one finishes",
    async () => {
      const tmp = path.join(base, "tmp");
      fs.mkdirSync(tmp);
      const many = path.join(await leftover(tmp), "root/many");
      fs.mkdirSync(many);
      const total = 40000;
      for (let index = 0; index < total; index += 1) {
        fs.writeFileSync(path.join(many, `${String(index)}.txt`), "x");
      }
      const left = () =>
        fs.existsSync(many) ? fs.readdirSync(many).length : 0;
      const tool = Bun.spawn(toolOn([TRIPLED]), {
        env: callerEnvironment({ TMPDIR: tmp }),
        stdout: "ignore",
        stderr: "ignore",
      });
      while (tool.exitCode === null && left() === total) {
        await Bun.sleep(1);
      }
      tool.kill("SIGTERM");
      expect(await tool.exited).toBe(143);
      expect(left()).toBeGreaterThan(0);

      const next = plant([TRIPLED], [], { env: { TMPDIR: tmp }, flags: OUT });
      expect([next.status, next.lines], next.error).toEqual(caught);
      expect(next.error).toContain(
        "Removed 1 temporary folder left behind by earlier runs.\n",
      );
      expect(fs.readdirSync(tmp)).toEqual([]);
    },
  );
});

describe("what a failed test leaves behind", () => {
  const RELABELS = ["relabels", "n=${n}", "N=${n}"];

  unix(
    "a process that a failed test left is ended before the next plant",
    async () => {
      const started = path.join(base, "started");
      const socket = path.join(base, "socket");
      fs.writeFileSync(
        path.join(root, "code/server.ts"),
        'import { double } from "./value.ts";\n' +
          `require("node:fs").appendFileSync(${JSON.stringify(started)}, process.pid + " ");\n` +
          `require("node:fs").rmSync(${JSON.stringify(socket)}, { force: true });\n` +
          `Bun.serve({ unix: ${JSON.stringify(socket)}, fetch: () => new Response(String(double(3))) });\n`,
      );
      // Like a server on a fixed port, a server that still answers is used and the new one ends.
      fs.writeFileSync(
        path.join(root, "code/value.test.ts"),
        'import { expect, test } from "bun:test";\n' +
          `const ask = () => fetch("http://localhost/", { unix: ${JSON.stringify(socket)} }).then((answer) => answer.text()).catch(() => "");\n` +
          'test("serves the double", async () => {\n' +
          '  let answer = await ask();\n  let server;\n  if (answer === "") {\n' +
          '    server = Bun.spawn([process.execPath, "code/server.ts"], { stdout: "ignore", stderr: "ignore" });\n  }\n' +
          '  while (answer === "") {\n    await Bun.sleep(20);\n    answer = await ask();\n  }\n' +
          '  expect(answer).toBe("6");\n  server?.kill();\n  await server?.exited;\n}, 20000);\n',
      );
      const run = plant([TRIPLED, RELABELS], [root], { cwd: root, flags: OUT });
      expect([run.status, run.lines], run.error).toEqual([
        1,
        [
          "CAUGHT triples: serves the double [AssertionError] failed",
          "MISSED relabels",
          "1 of 2 plants caught",
        ],
      ]);
      const pids = fs.readFileSync(started, "utf8").trim().split(" ");
      expect(pids.length).toBeGreaterThan(2);
      for (const pid of pids) {
        expect(await ended(Number(pid))).toBe(true);
      }
    },
  );

  test("no score is given when the unchanged copy fails after the last plant", () => {
    const rows = path.join(base, "rows");
    fs.writeFileSync(
      path.join(root, "code/value.test.ts"),
      TEST.replace(
        "  expect(double(3)).toBe(6);",
        `  const fs = require("node:fs");\n  const rows = ${JSON.stringify(rows)};\n` +
          '  fs.appendFileSync(rows, double(3) + ",");\n  expect(fs.readFileSync(rows, "utf8")).toBe("6,");\n  fs.rmSync(rows);',
      ),
    );
    const run = plant([TRIPLED, RELABELS], [], { flags: OUT });
    expect([run.status, run.lines], run.error).toEqual([
      2,
      [
        "CAUGHT triples: doubles [AssertionError] failed",
        "CAUGHT relabels: doubles [AssertionError] failed",
      ],
    ]);
    expect(run.error).toMatch(
      /^the unchanged copy passed before the first plant and fails after the last, .*\. The last run exited 1 and ended with:$/m,
    );
  });

  for (const [label, end, status] of [
    ["fails", 'throw new Error("the fourth run")', 1],
    ["exits before its tests have run", "process.exit(0)", 0],
  ] as const) {
    test(`one caught plant among others gets no score when the last run ${label}`, () => {
      const runs = path.join(base, "runs");
      fs.writeFileSync(
        path.join(root, "code/value.test.ts"),
        TEST.replace(
          "  expect(double(3)).toBe(6);",
          `  const fs = require("node:fs");\n  const runs = ${JSON.stringify(runs)};\n` +
            `  fs.appendFileSync(runs, "x");\n  if (fs.readFileSync(runs, "utf8") === "xxxx") ${end};\n` +
            "  expect(double(3)).toBe(6);",
        ),
      );
      const run = plant([TRIPLED, RELABELS], [], { flags: OUT });
      expect([run.status, run.lines], run.error).toEqual([
        2,
        ["CAUGHT triples: doubles [AssertionError] failed", "MISSED relabels"],
      ]);
      expect(run.error).toContain(
        `The last run exited ${String(status)} and ended with:`,
      );
    });
  }
});

describe("plant with scripts and Effect code", () => {
  test("the example in the README misses the mistake it describes", () => {
    const example = path.join(base, "example");
    for (const [from, to] of [
      ["examples/price/price.ts", "src/price.ts"],
      ["examples/price/price.test.ts", "src/price.test.ts"],
      ["examples/price/plants.json", "plants.json"],
      ["node_modules/effect/package.json", "node_modules/effect/package.json"],
      ["node_modules/effect/dist", "node_modules/effect/dist"],
    ] as const) {
      fs.cpSync(path.join(REPO, from), path.join(example, to), {
        recursive: true,
      });
    }
    const done = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        SCRIPT,
        ...usual,
        "src/price.ts",
        "src/price.test.ts",
        "plants.json",
        ".",
      ],
      { cwd: example, stdout: "pipe", stderr: "pipe" },
    );
    expect([done.exitCode, splitLines(done.stdout.toString())]).toEqual([
      1,
      [
        "CAUGHT never tries again: tries again after a failed request [Error] failed, but not at an assertion",
        "CAUGHT never gives up: gives up on a slow request [timeout] failed, but not at an assertion",
        "MISSED leaves a slow request running",
        "2 of 3 plants caught, 2 of them not at an assertion",
      ],
    ]);
  }, 180_000);

  test("a script run without its arguments fails before any plant, and a root may be called fresh", () => {
    fs.writeFileSync(path.join(root, "code/checks.ts"), CHECKS);
    const bare = plant([TRIPLED], [], { test: "checks.ts" });
    expect([bare.status, bare.lines]).toEqual([2, []]);
    expect(bare.error).toContain("the unchanged copy fails");
    const renamed = path.join(base, "fresh");
    fs.renameSync(root, renamed);
    root = renamed;
    const fresh = plant([TRIPLED], [root, "--", "{fresh}", "--strict"], {
      test: "checks.ts",
    });
    expect([fresh.status, fresh.lines]).toEqual([
      0,
      ["CAUGHT triples: doubles a number failed", "1 of 1 plants caught"],
    ]);
  });

  test("a script of its own making gets the arguments after two dashes and a fresh folder", () => {
    fs.writeFileSync(path.join(root, "code/checks.ts"), CHECKS);
    const run = plant(
      [TRIPLED, ["relabels", "`n=${n}`", "`N=${n}`"]],
      ["--", "{fresh}", "--strict"],
      { test: "checks.ts" },
    );
    expect([run.status, run.lines], run.error).toEqual([
      0,
      [
        "CAUGHT triples: doubles a number failed",
        "CAUGHT relabels: labels failed",
        "2 of 2 plants caught",
      ],
    ]);
  });

  test("a plant that breaks the import crashes the checker and is not caught", () => {
    fs.writeFileSync(path.join(root, "code/checks.ts"), CHECKS);
    const run = plant(
      [["breaks the export", "export const double", "const double"], TRIPLED],
      ["--", "{fresh}", "--strict"],
      { test: "checks.ts" },
    );
    expect([run.status, run.lines.slice(1)], run.error).toEqual([
      1,
      ["CAUGHT triples: doubles a number failed", "1 of 2 plants caught"],
    ]);
    expect(run.lines[0]).toMatch(
      /^CRASHED breaks the export: no failed test was named, the run ended with: /,
    );
  });

  test("a plants file that is missing, malformed or empty stops with the reason", () => {
    for (const plants of [
      [],
      [["two", "parts"]],
      [["label", "old", 3]],
      { label: ["old", "new"] },
    ]) {
      const run = plant(plants);
      expect([run.status, run.lines]).toEqual([2, []]);
      expect(run.error).toContain(
        "must hold a list of at least one [label, old, new]",
      );
    }
    for (const text of [null, '[["label", "old"']) {
      const run = plant(text);
      expect([run.status, run.lines]).toEqual([2, []]);
      expect(run.error).toContain("plants.json: ");
    }
  });

  test("the wrong number of arguments prints the usage and exits 2", () => {
    for (const script of [SCRIPT, BUNDLE]) {
      const done = Bun.spawnSync([
        process.execPath,
        "--no-env-file",
        script,
        "--help",
      ]);
      expect(done.exitCode).toBe(2);
      expect(done.stderr.toString()).toContain("Usage: planted-errors [");
    }
  });

  test("a program that holds the engine shows its own command in the usage", async () => {
    const run = await plantWith([TRIPLED], {}, { flags: ["one", "too many"] });
    expect(run.status).toBe(2);
    expect(run.lines).toContain(
      "Usage: bun other.mjs [OPTION...] SOURCE TEST PLANTS_JSON [ROOT] [-- TEST_ARGUMENT...]",
    );
  });

  test("a source that is not UTF-8 or a root that cannot be copied stops with the reason", () => {
    if (process.platform !== "win32") {
      Bun.spawnSync(["mkfifo", path.join(root, "code/pipe")]);
      const piped = plant([TRIPLED]);
      expect([piped.status, piped.lines]).toEqual([2, []]);
      expect(piped.error).toMatch(
        /^no copy of .*code could run with .*value\.ts: .*pipe/m,
      );
      fs.rmSync(path.join(root, "code/pipe"));
    }
    fs.writeFileSync(
      path.join(root, "code/value.ts"),
      Buffer.concat([
        Buffer.from("// caf\xe9\n", "latin1"),
        Buffer.from(SOURCE),
      ]),
    );
    const run = plant([TRIPLED]);
    expect([run.status, run.lines]).toEqual([2, []]);
    expect(run.error).toMatch(
      /^no copy of .* could run with .*value\.ts is not UTF-8 text$/m,
    );
  });

  unix(
    "the test runs at a priority ten steps lower than the script's caller",
    () => {
      const expected = os.getPriority() + 10;
      if (expected > 19) {
        return;
      }
      fs.writeFileSync(
        path.join(root, "code/priority.ts"),
        'import * as os from "node:os";\nprocess.exit(os.getPriority() === Number(process.argv[2]) ? 0 : 1);\n',
      );
      const run = plant([["absent", "n * 4", "x"]], ["--", String(expected)], {
        test: "priority.ts",
      });
      expect([run.status, run.lines], run.error).toEqual([
        1,
        [
          "NOT APPLIED absent: the text to replace occurs 0 times",
          "0 of 1 plants caught",
        ],
      ]);
    },
  );

  test("a load above the CPU count warns once at start and the run goes on", async () => {
    const busy = await plantWith([TRIPLED], {
      loadAverage: () => Option.some(23.5),
      cpuCount: () => 22,
    });
    expect([busy.status, busy.lines.slice(2)]).toEqual([
      0,
      [
        "CAUGHT triples: doubles [AssertionError] failed",
        "1 of 1 plants caught",
      ],
    ]);
    expect(busy.lines[0]).toMatch(
      /^The 1-minute load is 23\.5 on 22 CPUs, .*\. Ask the other program\.$/,
    );
    expect(busy.lines[1]).toMatch(/^The unchanged copy took /);
    for (const machine of [
      { loadAverage: () => Option.some(22), cpuCount: () => 22 },
      { loadAverage: () => Option.none<number>() },
    ]) {
      const quiet = await plantWith([TRIPLED], machine);
      expect([quiet.status, quiet.lines.slice(1)]).toEqual([
        0,
        [
          "CAUGHT triples: doubles [AssertionError] failed",
          "1 of 1 plants caught",
        ],
      ]);
      expect(quiet.lines[0]).toMatch(/^The unchanged copy took /);
    }
  });

  test("a plant whose test runs past the limit is not caught and the next plant still runs", async () => {
    const started = path.join(base, "started");
    const hangs = ["hangs", "n * 2;\n", `n * 2;\n${hang(started)}`];
    const began = performance.now();
    const run = await plantWith(
      [hangs, TRIPLED],
      { limitSeconds: 3 },
      { flags: OUT },
    );
    expect(performance.now() - began).toBeLessThan(20_000);
    for (const pid of await startedPids(started)) {
      expect(await ended(pid)).toBe(true);
    }
    expect([run.status, run.lines.slice(1)]).toEqual([
      1,
      [
        "TIMED OUT hangs: the run took more than 3 s and no test had failed, so it doesn't count as caught",
        "CAUGHT triples: doubles [AssertionError] failed",
        "1 of 2 plants caught",
      ],
    ]);
  });

  test("an endless loop is stopped after a limit taken from the unchanged copy, long before 30 minutes", async () => {
    const run = await plantWith(
      [["loops", "n * 2;\n", "n * 2;\nfor (;;) {}\n"]],
      {
        floorSeconds: 2,
      },
    );
    const [, loops = "", score] = run.lines;
    const seconds =
      /^TIMED OUT loops: the run took more than (\d+) s and /.exec(loops);
    const unchanged = /^The unchanged copy took (\d+\.\d) s/.exec(
      run.lines[0] ?? "",
    );
    expect([run.status, score]).toEqual([1, "0 of 1 plants caught"]);
    expect(Number(seconds?.[1])).toBeGreaterThanOrEqual(2);
    // The estimate rounds the time to a tenth of a second, which the limit multiplies by 20.
    expect(Number(seconds?.[1])).toBeLessThanOrEqual(
      Math.max(2, Number(unchanged?.[1]) * 20 + 2),
    );
  });

  // One test fails at once, and the next waits for an answer that the plant removed.
  const WAITS = `
import { expect, test } from "bun:test";
import { double } from "./value.ts";
test("doubles", () => { expect(double(3)).toBe(6); });
test("answers", () => new Promise<void>((done) => { if (double(3) === 6) done(); }), 60_000);
`;
  test("a plant that fails a test before the limit stops its run is caught", async () => {
    fs.writeFileSync(path.join(root, "code/value.test.ts"), WAITS);
    const run = await plantWith([TRIPLED], { limitSeconds: 3 });
    expect([run.status, run.lines.slice(1)]).toEqual([
      0,
      [
        "CAUGHT triples: doubles [AssertionError] failed, and the run was stopped because it took more than 3 s",
        "1 of 1 plants caught",
      ],
    ]);
  });

  test("a stopped run isn't caught by a name that the unchanged copy printed too", async () => {
    fs.writeFileSync(
      path.join(root, "code/value.test.ts"),
      WAITS.replace(
        "{ expect(double(3)).toBe(6); }",
        '{ console.log("(fail) retry 1 of 3"); }',
      ),
    );
    const run = await plantWith([TRIPLED], { limitSeconds: 3 });
    expect([run.status, run.lines.slice(1)]).toEqual([
      1,
      [
        "TIMED OUT triples: the run took more than 3 s and no test had failed, so it doesn't count as caught",
        "0 of 1 plants caught",
      ],
    ]);
  });

  test("a log line of the code is no failed test when the limit stops the run", async () => {
    fs.writeFileSync(
      path.join(root, "code/check.ts"),
      'import { double } from "./value.ts";\nconsole.log(double(3) === 6 ? "PASS  doubles" : "FAIL  doubles");\n',
    );
    const run = await plantWith(
      [
        [
          "retries for ever",
          "n * 2;\n",
          'n * 2;\nconsole.log("ERROR: failed, retrying");\nfor (;;) {}\n',
        ],
      ],
      { limitSeconds: 2 },
      { test: "check.ts" },
    );
    expect([run.status, run.lines.slice(1)]).toEqual([
      1,
      [
        "TIMED OUT retries for ever: the run took more than 2 s and no test had failed, so it doesn't count as caught",
        "0 of 1 plants caught",
      ],
    ]);
  });

  test("an unchanged copy that hangs gives no score and says why", async () => {
    fs.writeFileSync(
      path.join(root, "code/value.test.ts"),
      TEST.replace(
        'test("doubles", () =>',
        'test("doubles", async () =>',
      ).replace("  expect(", "  await Bun.sleep(60_000);\n  expect("),
    );
    const run = await plantWith([TRIPLED], { limitSeconds: 2 });
    expect([run.status, run.lines]).toEqual([
      2,
      [expect.stringMatching(/Its run took more than 2 s$/)],
    ]);
  });

  test("a plant may take much longer than the unchanged copy", async () => {
    const slow = TEST.replace("expect(", "Bun.sleepSync(500);\n  expect(");
    fs.writeFileSync(path.join(root, "code/value.test.ts"), slow);
    const run = await plantWith(
      [["slows", "n * 2;\n", "n * 2;\nBun.sleepSync(2_500);\n"], TRIPLED],
      { floorSeconds: 0 },
    );
    expect(run.lines.slice(1)).toEqual([
      "MISSED slows",
      "CAUGHT triples: doubles [AssertionError] failed",
      "1 of 2 plants caught",
    ]);
  });

  const ALLOCATES =
    "const held: Array<Uint8Array> = [];\n" +
    "while (held.length < 30) held.push(new Uint8Array(50_000_000).fill(1));\n" +
    "Bun.sleepSync(40_000);\n";
  for (const [where, code] of [
    ["the test", ALLOCATES],
    [
      "a program that the test starts",
      `Bun.spawnSync([process.execPath, "-e", ${JSON.stringify(ALLOCATES)}]);\n`,
    ],
  ] as const) {
    unix(
      `a plant that fills the memory through ${where} is stopped and the next plant still runs`,
      async () => {
        const run = await plantWith(
          [["fills", "n * 2;\n", `n * 2;\n${code}`], TRIPLED],
          { floorBytes: 1e9 },
        );
        expect([run.status, run.lines.slice(1)]).toEqual([
          1,
          [
            "OUT OF MEMORY fills: the run held more than 1.0 GB of memory and no test had failed, so it doesn't count as caught",
            "CAUGHT triples: doubles [AssertionError] failed",
            "1 of 2 plants caught",
          ],
        ]);
      },
    );
  }

  test("a plant may hold four times the memory of the unchanged copy", async () => {
    const readings = [3e9, 11e9, 11e9];
    const run = await plantWith([TRIPLED], {
      groupMemory: Option.some(() => readings.shift() ?? 0),
    });
    expect(run.lines.slice(1)).toEqual([
      "CAUGHT triples: doubles [AssertionError] failed",
      "1 of 1 plants caught",
    ]);
  });

  test("a system whose memory can't be read keeps the time limit and says so", async () => {
    const run = await plantWith([TRIPLED], { groupMemory: Option.none() });
    expect([run.status, run.lines.slice(1)]).toEqual([
      0,
      [
        expect.stringMatching(
          /^The tool can't read a run's memory on this system, so only the limit of \d+ s stops a planted endless loop\.$/,
        ),
        "CAUGHT triples: doubles [AssertionError] failed",
        "1 of 1 plants caught",
      ],
    ]);
  });

  test("before the first plant the unchanged run's wall and CPU time are scaled to every plant", async () => {
    const slow = TEST.replace(
      "expect(double(3)).toBe(6);",
      "await Bun.sleep(500);\n  const began = process.cpuUsage();\n" +
        "  while ((process.cpuUsage(began).user + process.cpuUsage(began).system) / 1e6 < 0.2) {}\n  expect(double(3)).toBe(6);",
    ).replace('test("doubles", () =>', 'test("doubles", async () =>');
    fs.writeFileSync(path.join(root, "code/value.test.ts"), slow);
    const run = await plantWith(
      [TRIPLED, ["relabels", "n=${n}", "N=${n}"], ["absent", "n * 4", "x"]],
      {},
    );
    expect([
      run.status,
      run.lines.slice(1).map((line) => line.split(":")[0]),
    ]).toEqual([
      1,
      [
        "CAUGHT triples",
        "MISSED relabels",
        "NOT APPLIED absent",
        "1 of 3 plants caught",
      ],
    ]);
    const match =
      /^The unchanged copy took (\d+\.\d) s, so (\d+) plants, and a last run if one is caught, should take about (\d+\.\d) s \(1 more will not apply\)\. It used (\d+\.\d) CPU seconds, so they should use about (\d+\.\d)\.$/.exec(
        run.lines[0] ?? "",
      );
    expect(match).not.toBeNull();
    const [wall, plants, allWall, cpu, allCpu] = (match ?? [])
      .slice(1)
      .map(Number);
    expect(plants).toBe(2);
    expect(wall).toBeGreaterThanOrEqual(0.7);
    expect(cpu).toBeGreaterThanOrEqual(0.2);
    expect(cpu).toBeLessThan(wall ?? 0);
    expect(Math.abs((allWall ?? 0) - 3 * (wall ?? 0))).toBeLessThan(0.05);
    expect(Math.abs((allCpu ?? 0) - 3 * (cpu ?? 0))).toBeLessThan(0.05);
  });
});

describe("a Python test file", () => {
  const PYTHON = Bun.which(process.platform === "win32" ? "python" : "python3");
  // CI has Python, so a test that is skipped there would hide a broken runner.
  const python =
    PYTHON === null && process.env["CI"] === undefined ? test.skip : test;
  const PY_SOURCE =
    'def double(number):\n    return number * 2\n\n\ndef label(number):\n    return f"n={number}"\n';
  const FIND_SOURCE =
    "from pathlib import Path\nimport sys\nsys.path.insert(0, str(Path(__file__).parent))\n";
  const UNITTEST_CLASS =
    "import unittest\nfrom value import double\n\n\nclass Value(unittest.TestCase):\n" +
    "    def test_double(self):\n        self.assertEqual(double(3), 6)\n\n\n";
  const PY_TEST = `${FIND_SOURCE}${UNITTEST_CLASS}unittest.main()\n`;
  const PY_CHECKS =
    `${FIND_SOURCE}from value import double, label\n\nevidence = Path(sys.argv[1])\nevidence.mkdir()\n` +
    'print("ERROR: the fixture was slow to answer")  # a line of its own, not a failed test\n' +
    'checks = [("doubles a number", double(3) == 6, f"got {double(3)}"), ("labels", label(1) == "n=1", ""),\n' +
    '          ("takes its second argument", sys.argv[2:] == ["--strict"], str(sys.argv[2:])),\n' +
    '          ("its folder is outside the copy", not evidence.resolve().is_relative_to(Path.cwd()), "")]\n' +
    "for name, passed, detail in checks:\n" +
    '    print(f"{\'PASS\' if passed else \'FAIL\'}  {name}" + ("" if passed else f"  {detail}"))\n' +
    "sys.exit(not all(passed for _, passed, _ in checks))\n";
  const PY_TRIPLED = ["triples", "number * 2", "number * 3"];
  const py = { source: "value.py", test: "test_value.py" };
  const empty = "No tests ran: ";
  const silent = "test_value.py printed nothing for the unchanged copy.";
  const caught = [
    0,
    [
      "CAUGHT triples: test_double [AssertionError] failed",
      "1 of 1 plants caught",
    ],
  ];
  const writeTest = (text: string) => {
    fs.writeFileSync(path.join(root, "code/test_value.py"), text);
  };

  beforeEach(() => {
    fs.writeFileSync(path.join(root, "code/value.py"), PY_SOURCE);
    writeTest(PY_TEST);
  });

  python(
    "unittest's failures and errors are caught, and a file that doesn't load is crashed",
    () => {
      const run = plant(
        [
          PY_TRIPLED,
          ["raises", "return number * 2", "raise ValueError(number)"],
          ["relabels", "n={number}", "N={number}"],
          ["breaks the syntax", "def double(number):", "def double(number:"],
          ["absent", "number * 4", "x"],
        ],
        [],
        py,
      );
      expect([run.status, run.lines], run.error).toEqual([
        1,
        [
          "CAUGHT triples: test_double [AssertionError] failed",
          "CAUGHT raises: test_double [ValueError] failed, but not at an assertion",
          "MISSED relabels",
          expect.stringMatching(
            /^CRASHED breaks the syntax: no failed test was named, the run ended with: SyntaxError: /,
          ),
          "NOT APPLIED absent: the text to replace occurs 0 times",
          "2 of 5 plants caught, 1 of them not at an assertion",
        ],
      ]);
      expect(fs.readFileSync(path.join(root, "code/value.py"), "utf8")).toBe(
        PY_SOURCE,
      );
      const rooted = plant([PY_TRIPLED], [root], py);
      expect([rooted.status, rooted.lines], rooted.error).toEqual(caught);
    },
  );

  python("an empty unittest selection stops before scoring", () => {
    // Without its exit, unittest leaves the code 0, as Python before 3.12 always does.
    for (const main of ["unittest.main()", "unittest.main(exit=False)"]) {
      writeTest(PY_TEST.replace("unittest.main()", main));
      const run = plant([PY_TRIPLED], ["--", "-k", "unmatched"], py);
      expect([run.status, run.lines], main).toEqual([2, []]);
      expect(run.error).toContain(empty);
    }
    // One of two suites is empty.
    writeTest(
      `${FIND_SOURCE}${UNITTEST_CLASS}run = unittest.TextTestRunner().run\nrun(unittest.TestSuite())\nsuite = unittest.defaultTestLoader.loadTestsFromTestCase(Value)\nsys.exit(not run(suite).wasSuccessful())\n`,
    );
    const suites = plant([PY_TRIPLED], [], py);
    expect([suites.status, suites.lines], suites.error).toEqual(caught);
    writeTest(PY_TEST);
    const selected = plant([PY_TRIPLED], ["--", "-k", "double"], py);
    expect([selected.status, selected.lines], selected.error).toEqual(caught);
  });

  for (const [label, main] of [
    ["native exit", "unittest.main()"],
    ["exit 5", "unittest.main(exit=False)\nsys.exit(5)"],
    ["exit disabled", "unittest.main(exit=False)"],
  ] as const) {
    python(
      `a unittest setup error keeps its traceback at zero tests (${label})`,
      () => {
        writeTest(
          PY_TEST.replace(
            "    def test_double",
            '    @classmethod\n    def setUpClass(cls):\n        raise RuntimeError("fixture could not start")\n\n    def test_double',
          ).replace("unittest.main()", main),
        );
        const run = plant([PY_TRIPLED], [], py);
        expect([run.status, run.lines]).toEqual([2, []]);
        expect(run.error).toContain("RuntimeError: fixture could not start");
        expect(run.error).not.toContain(empty);
      },
    );
  }

  python("a file that exits 0 before its first test stops the run", () => {
    writeTest(
      PY_TEST.replace(
        "    def test_double",
        '    @classmethod\n    def setUpClass(cls):\n        print("needs a server")\n        sys.exit(0)\n\n    def test_double',
      ),
    );
    const run = plant([PY_TRIPLED], [], py);
    expect([run.status, run.lines], run.error).toEqual([2, []]);
    expect(run.error).toContain("exited 0 and ended with:\nneeds a server");
  });

  python("a failing unchanged copy shows unittest's traceback", () => {
    fs.writeFileSync(
      path.join(root, "code/value.py"),
      PY_SOURCE.replace("* 2", "* 5"),
    );
    for (const [main, status] of [
      ["unittest.main()", 1],
      ["unittest.main(exit=False)", 0],
    ] as const) {
      writeTest(PY_TEST.replace("unittest.main()", main));
      const run = plant([["triples", "number * 5", "number * 3"]], [], py);
      expect([run.status, run.lines]).toEqual([2, []]);
      expect(run.error).toContain(`exited ${String(status)} and ended with:`);
      expect(run.error).toContain("AssertionError: 15 != 6");
    }
  });

  python("a failed test counts when the file hides it with exit=False", () => {
    // The first run is the code's own, which is meant to fail.
    const nested =
      "class Broken(unittest.TestCase):\n    def runTest(self):\n        self.fail()\n\n\nunittest.TextTestRunner().run(Broken())\n";
    writeTest(
      PY_TEST.replace(
        "unittest.main()",
        `${nested}unittest.main(exit=False, argv=["", "Value"])`,
      ),
    );
    const run = plant(
      [PY_TRIPLED, ["relabels", "n={number}", "N={number}"]],
      [],
      py,
    );
    expect([run.status, run.lines], run.error).toEqual([
      1,
      [
        "CAUGHT triples: test_double [AssertionError] failed",
        "MISSED relabels",
        "1 of 2 plants caught",
      ],
    ]);
  });

  python(
    "a unittest run names only its failed tests, not what they print",
    () => {
      writeTest(
        PY_TEST.replace(
          "        self.assert",
          '        if double(3) != 6: print("FAIL  printed by the test")\n        self.assert',
        ),
      );
      const run = plant([PY_TRIPLED], [], py);
      expect([run.status, run.lines], run.error).toEqual(caught);
    },
  );

  python("a session that forces colour still gets plain headings", () => {
    writeTest(
      `import subprocess\n${PY_TEST.replace(
        "        self.assert",
        '        child = subprocess.run([sys.executable, "-c", "1/0"], capture_output=True, text=True)\n' +
          '        self.assertNotIn("\\x1b[", child.stderr)\n        self.assert',
      )}`,
    );
    const env = { FORCE_COLOR: "1", PYTHON_COLORS: "1" };
    const run = plant([PY_TRIPLED], [], { ...py, env });
    expect([run.status, run.lines], run.error).toEqual(caught);
  });

  python(
    "a file beside TEST doesn't replace one of Python's own modules",
    () => {
      fs.writeFileSync(
        path.join(root, "code/random.py"),
        'raise RuntimeError("the wrong module")\n',
      );
      writeTest(`import random\n${PY_TEST}`);
      const run = plant([PY_TRIPLED], [root], { ...py, cwd: root });
      expect([run.status, run.lines], run.error).toEqual(caught);
    },
  );

  python(
    "a copy holds no bytecode that could hide a plant, and no virtual environment",
    () => {
      // Python uses such a file without a look at the source it came from.
      const compiled = Bun.spawnSync([
        PYTHON ?? "",
        "-c",
        "import py_compile, sys; py_compile.compile(sys.argv[1], invalidation_mode=py_compile.PycInvalidationMode.UNCHECKED_HASH)",
        path.join(root, "code/value.py"),
      ]);
      expect(compiled.exitCode, compiled.stderr.toString()).toBe(0);
      expect(fs.existsSync(path.join(root, "code/__pycache__"))).toBe(true);
      for (const name of [".venv", "env"]) {
        const folder = path.join(root, "code", name);
        fs.mkdirSync(folder);
        fs.writeFileSync(path.join(folder, "pyvenv.cfg"), "");
        if (process.platform !== "win32") {
          // An absolute link, which would stop the run.
          fs.symlinkSync(PYTHON ?? "", path.join(folder, "python"));
        }
      }
      writeTest(
        PY_TEST.replace(
          "        self.assert",
          '        here = Path(__file__).parent\n        self.assertEqual([name for name in (".venv", "env", "__pycache__") if (here / name).exists()], [])\n        self.assert',
        ),
      );
      const run = plant([PY_TRIPLED], [], py);
      expect([run.status, run.lines], run.error).toEqual(caught);
    },
  );

  python(
    "a file in a virtual environment stops the run, because no copy holds it",
    () => {
      const folder = path.join(root, "code/env");
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, "pyvenv.cfg"), "");
      fs.writeFileSync(path.join(folder, "value.py"), PY_SOURCE);
      fs.writeFileSync(path.join(folder, "test_value.py"), PY_TEST);
      const inside = { source: "env/value.py", test: "env/test_value.py" };
      const run = plant([PY_TRIPLED], [root], inside);
      expect([run.status, run.lines]).toEqual([2, []]);
      expect(run.error).toContain(
        "is in a folder that the copies leave out: .git, __pycache__ or a Python virtual environment",
      );
    },
  );

  python("a unittest file finds its own path from another folder", () => {
    fs.writeFileSync(
      path.join(root, "code/cli.py"),
      "from value import double\nprint(double(3))\n",
    );
    writeTest(
      `import subprocess, tempfile\n${PY_TEST.replace(
        "        self.assertEqual(double(3), 6)",
        '        script = str(Path(__file__).parent / "cli.py")\n        with tempfile.TemporaryDirectory() as folder:\n' +
          "            run = subprocess.run([sys.executable, script], cwd=folder, capture_output=True, text=True)\n" +
          '        self.assertEqual(run.stdout.strip(), "6", run.stderr)',
      )}`,
    );
    const run = plant([PY_TRIPLED], [root], {
      ...py,
      cwd: path.join(root, "code"),
    });
    expect([run.status, run.lines], run.error).toEqual(caught);
  });

  python("a unittest file can start processes that load it again", () => {
    writeTest(
      PY_TEST.replace(
        "class Value",
        "def triple_of_double(number):\n    return double(number) * 3\n\n\nclass Value",
      )
        .replace(
          "        self.assertEqual(double(3), 6)",
          '        with multiprocessing.get_context("spawn").Pool(1) as pool:\n            self.assertEqual(pool.map(triple_of_double, [1]), [6])',
        )
        .replace("import unittest", "import multiprocessing, unittest")
        .replace(
          "unittest.main()",
          'if __name__ == "__main__":\n    unittest.main()',
        ),
    );
    const run = plant([PY_TRIPLED], [], py);
    expect([run.status, run.lines], run.error).toEqual(caught);
  });

  python(
    "a script of its own making gets the arguments and is caught by its FAIL lines",
    () => {
      fs.writeFileSync(path.join(root, "code/test_checks.py"), PY_CHECKS);
      const options = { source: "value.py", test: "test_checks.py" };
      const run = plant(
        [
          PY_TRIPLED,
          ["relabels", "n={number}", "N={number}"],
          ["breaks the syntax", "def double(number):", "def double(number:"],
        ],
        ["--", "{fresh}", "--strict"],
        options,
      );
      expect([run.status, run.lines], run.error).toEqual([
        1,
        [
          "CAUGHT triples: doubles a number failed",
          "CAUGHT relabels: labels failed",
          expect.stringMatching(
            /^CRASHED breaks the syntax: no failed test was named, /,
          ),
          "2 of 3 plants caught",
        ],
      ]);
      const bare = plant([PY_TRIPLED], [], options);
      expect([bare.status, bare.lines]).toEqual([2, []]);
      expect(bare.error).toContain("IndexError");
    },
  );

  python(
    "a file whose tests nothing starts misses the plant, and stderr says why",
    () => {
      const FUNCTION =
        "from value import double\n\ndef test_double():\n    assert double(3) == 6\n";
      for (const text of [
        FUNCTION,
        `from unittest import mock\n${FUNCTION}`,
        UNITTEST_CLASS,
      ]) {
        writeTest(FIND_SOURCE + text);
        const run = plant([PY_TRIPLED], [], py);
        expect([run.status, run.lines], text).toEqual([
          1,
          ["MISSED triples", "0 of 1 plants caught"],
        ]);
        expect(run.error).toContain(silent);
      }
    },
  );

  python("a script that prints only what fails is used", () => {
    const fails =
      "if not passed:\n    print('FAIL  doubles')\n    sys.exit(1)\n";
    for (const [text, name] of [
      [
        `from value import double\npassed = double(3) == 6\n${fails}`,
        "doubles",
      ],
      [
        `import io\n${UNITTEST_CLASS}tests = unittest.defaultTestLoader.loadTestsFromTestCase(Value)\npassed = unittest.TextTestRunner(stream=io.StringIO()).run(tests).wasSuccessful()\n${fails}`,
        "test_double [AssertionError]",
      ],
    ] as const) {
      writeTest(FIND_SOURCE + text);
      const run = plant([PY_TRIPLED], [], py);
      expect([run.status, run.lines], text).toEqual([
        0,
        [`CAUGHT triples: ${name} failed`, "1 of 1 plants caught"],
      ]);
      expect(run.error).toContain(silent);
    }
  });

  python(
    "a stopped run is caught by a test that failed before, and by a script's FAIL line, not by what a test prints",
    async () => {
      const lines = ["ERROR: request", "FAIL: request", "FAIL  request"];
      const machine = { limitSeconds: 3 };
      const run = await plantWith(
        lines.map((line) => [
          `logs ${line}`,
          "return number * 2",
          `print("${line}", flush=True)\n    while True: pass`,
        ]),
        machine,
        py,
      );
      expect([run.status, run.lines.slice(-4)]).toEqual([
        1,
        [
          ...lines.map(
            (line) =>
              `TIMED OUT logs ${line}: the run took more than 3 s and no test had failed, so it doesn't count as caught`,
          ),
          "0 of 3 plants caught",
        ],
      ]);
      writeTest(
        PY_TEST.replace(
          "unittest.main()",
          "    def test_waits(self):\n        while double(3) != 6: pass\n\n\nunittest.main()",
        ),
      );
      const loop = await plantWith([PY_TRIPLED], machine, py);
      expect([loop.status, loop.lines.slice(-2)]).toEqual([
        0,
        [
          "CAUGHT triples: test_double [AssertionError] failed, and the run was stopped because it took more than 3 s",
          "1 of 1 plants caught",
        ],
      ]);
      writeTest(
        `${FIND_SOURCE}from value import double\nif double(3) != 6:\n    print('FAIL  doubles')\n    while True: pass\n`,
      );
      const script = await plantWith([PY_TRIPLED], machine, py);
      expect([script.status, script.lines.slice(-2)]).toEqual([
        0,
        [
          "CAUGHT triples: doubles failed, and the run was stopped because it took more than 3 s",
          "1 of 1 plants caught",
        ],
      ]);
    },
  );

  test("a script that runs bun test is caught by the tests that it names", () => {
    const runs = (flags: string) =>
      `const done = Bun.spawnSync([process.execPath, "test", ${flags}"./value.test.ts"], { cwd: import.meta.dir });\n` +
      "console.log(done.stdout.toString() + done.stderr.toString());\nprocess.exit(done.exitCode);\n";
    const check = { source: "value.ts", test: "check.ts" };
    // With --bail, Bun doesn't print its count of failed tests.
    for (const flags of ["", '"--bail", ']) {
      fs.writeFileSync(path.join(root, "code/check.ts"), runs(flags));
      const run = plant([TRIPLED], [], check);
      expect([run.status, run.lines], run.error).toEqual([
        0,
        [
          "CAUGHT triples: doubles [AssertionError] failed",
          "1 of 1 plants caught",
        ],
      ]);
    }
    // A hook that fails is no failed test here either.
    fs.writeFileSync(
      path.join(root, "code/value.test.ts"),
      `${TEST.replace("{ expect", "{ beforeAll, expect").replace("expect(double(3)).toBe(6);", "")}beforeAll(() => { if (double(3) !== 6) throw new Error("no fixture"); });\n`,
    );
    const hook = plant([TRIPLED], [], check);
    expect([hook.status, hook.lines], hook.error).toEqual([
      1,
      [
        expect.stringMatching(/^CRASHED triples: no failed test was named, /),
        "0 of 1 plants caught",
      ],
    ]);
  });

  python("a unittest in another process names no failed test", () => {
    fs.writeFileSync(
      path.join(root, "code/check.py"),
      'import subprocess, sys\nfrom pathlib import Path\nsys.exit(subprocess.run([sys.executable, str(Path(__file__).with_name("test_value.py"))]).returncode)\n',
    );
    const run = plant([PY_TRIPLED], [], {
      source: "value.py",
      test: "check.py",
    });
    expect([run.status, run.lines], run.error).toEqual([
      1,
      [
        "CRASHED triples: no failed test was named, the run ended with: FAILED (failures=1)",
        "0 of 1 plants caught",
      ],
    ]);
  });

  python("a test file that unittest's search can't load fails no test", () => {
    // unittest makes up a test for such a file and reports it as an error.
    fs.writeFileSync(
      path.join(root, "code/run_tests.py"),
      `${FIND_SOURCE}import unittest\nunittest.main(module=None, argv=["", "discover", "-s", str(Path(__file__).parent)])\n`,
    );
    writeTest(PY_TEST.replace("unittest.main()", ""));
    const run = plant(
      [
        PY_TRIPLED,
        ["breaks the syntax", "def double(number):", "def double(number:"],
        ["renames the function", "def double(", "def twice("],
      ],
      [],
      { source: "value.py", test: "run_tests.py" },
    );
    expect([run.status, run.lines], run.error).toEqual([
      1,
      [
        "CAUGHT triples: test_double [AssertionError] failed",
        expect.stringMatching(
          /^CRASHED breaks the syntax: no failed test was named, /,
        ),
        expect.stringMatching(
          /^CRASHED renames the function: no failed test was named, /,
        ),
        "1 of 3 plants caught",
      ],
    ]);
  });

  test("a line of bun test is no failed test when no bun test ran", () => {
    fs.writeFileSync(
      path.join(root, "code/check.ts"),
      'import { double } from "./value.ts";\nif (double(3) !== 6) { console.log("(fail) answers"); process.exit(1); }\n',
    );
    const run = plant([TRIPLED], [], { source: "value.ts", test: "check.ts" });
    expect([run.status, run.lines], run.error).toEqual([
      1,
      [
        "CRASHED triples: no failed test was named, the run ended with: (fail) answers",
        "0 of 1 plants caught",
      ],
    ]);
  });

  test("a line of the code is no failed test when bun test counts none", () => {
    fs.writeFileSync(
      path.join(root, "code/value.test.ts"),
      'import { test } from "bun:test";\nimport { double } from "./value.ts";\ntest("reports", () => { if (double(3) !== 6) console.log("(fail) sync"); });\n',
    );
    fs.writeFileSync(
      path.join(root, "code/check.ts"),
      'const run = Bun.spawnSync([process.execPath, "test", "./value.test.ts"], { cwd: import.meta.dir, stdout: "inherit", stderr: "inherit" });\n' +
        'const { double } = await import("./value.ts");\nif (run.exitCode !== 0 || double(3) !== 6) { console.log("could not build"); process.exit(1); }\n',
    );
    const run = plant([TRIPLED], [], { source: "value.ts", test: "check.ts" });
    expect([run.status, run.lines], run.error).toEqual([
      1,
      [
        "CRASHED triples: no failed test was named, the run ended with: could not build",
        "0 of 1 plants caught",
      ],
    ]);
  });

  python("a test that was expected to fail and passes counts as failed", () => {
    writeTest(
      PY_TEST.replace(
        "    def test_double",
        "    @unittest.expectedFailure\n    def test_double",
      ).replace("double(3), 6", "double(3), 9"),
    );
    const run = plant([PY_TRIPLED], [], py);
    expect([run.status, run.lines], run.error).toEqual([
      0,
      [
        "CAUGHT triples: test_double [unexpected success] failed",
        "1 of 1 plants caught",
      ],
    ]);
  });

  describe("unittest's own result decides, not what the code prints", () => {
    const BANNER =
      'print("=" * 80); print("ERROR: disk is full"); print("-" * 80)';
    const crashed = [
      1,
      [
        expect.stringMatching(/^CRASHED plant: no failed test was named, /),
        "0 of 1 plants caught",
      ],
    ];
    const LOGS = `return number * 2`;

    python("when the code ends the run while it loads", () => {
      const run = plant(
        [
          [
            "plant",
            "def label(",
            `${BANNER}\nprint("FAIL  disk is full")\nraise SystemExit(1)\n\n\ndef label(`,
          ],
        ],
        [],
        py,
      );
      expect([run.status, run.lines], run.error).toEqual(crashed);
    });

    python(
      "when a file exits 0 without the tests of the unchanged copy",
      () => {
        // The first runner makes up a failed test for a file that it can't load, and the second one passes.
        fs.writeFileSync(
          path.join(root, "code/test_inner.py"),
          PY_TEST.replace("unittest.main()\n", ""),
        );
        writeTest(
          `${FIND_SOURCE}import unittest\n\n\nclass Other(unittest.TestCase):\n    def test_other(self):\n        pass\n\n\ninner = unittest.defaultTestLoader.loadTestsFromName("test_inner")\nunittest.TextTestRunner().run(inner)\nunittest.main(exit=False)\n`,
        );
        const broken = plant(
          [["plant", "def double(", "def double((("]],
          [],
          py,
        );
        expect([broken.status, broken.lines], broken.error).toEqual(crashed);
        writeTest(PY_TEST);
        const ended = plant(
          [["plant", "def label(", "raise SystemExit(0)\n\n\ndef label("]],
          [],
          py,
        );
        expect([ended.status, ended.lines], ended.error).toEqual(crashed);
      },
    );

    python("when a later step of the file fails", () => {
      writeTest(
        `${PY_TEST.replace("unittest.main()", "unittest.main(exit=False)")}import value\nif not hasattr(value, "label"):\n    ${BANNER}\n    sys.exit(1)\n`,
      );
      const run = plant([["plant", "def label(", "def tag("]], [], py);
      expect([run.status, run.lines], run.error).toEqual([
        1,
        [
          `CRASHED plant: no failed test was named, the run ended with: ${"-".repeat(80)}`,
          "0 of 1 plants caught",
        ],
      ]);
    });

    python("when a test fails as expected and a later step fails", () => {
      writeTest(
        `${PY_TEST.replace(
          "    def test_double",
          "    @unittest.expectedFailure\n    def test_double",
        )
          .replace("double(3), 6", "double(3), 9")
          .replace(
            "unittest.main()",
            "unittest.main(exit=False)",
          )}sys.exit(double(1) != 2)\n`,
      );
      const run = plant(
        [["plant", LOGS, `${BANNER}\n    return number * 4`]],
        [],
        py,
      );
      expect([run.status, run.lines], run.error).toEqual(crashed);
    });

    python("when the error of a file that doesn't load holds one", () => {
      fs.writeFileSync(
        path.join(root, "code/run_tests.py"),
        `${FIND_SOURCE}import unittest\nunittest.main(module=None, argv=["", "discover", "-s", str(Path(__file__).parent)])\n`,
      );
      writeTest(PY_TEST.replace("unittest.main()", ""));
      const run = plant(
        [
          [
            "plant",
            "def label(",
            'raise ValueError("\\n" + "=" * 80 + "\\nERROR: disk is full")\n\n\ndef label(',
          ],
        ],
        [],
        { source: "value.py", test: "run_tests.py" },
      );
      expect([run.status, run.lines], run.error).toEqual(crashed);
    });

    python(
      "and a description of any length and look keeps the test's name",
      () => {
        writeTest(
          PY_TEST.replace(
            "        self.assertEqual(double(3), 6)",
            `        with self.subTest("SELECT a\\nFROM x\\n\\n${"=".repeat(70)}\\nJOIN y\\nON 1\\n${"-".repeat(70)}"):\n            self.assertEqual(double(3), 6)`,
          ),
        );
        const run = plant([PY_TRIPLED], [], py);
        expect([run.status, run.lines], run.error).toEqual(caught);
      },
    );

    python("and a failed test counts when it quotes another run", () => {
      // The project that this code makes has a test of its own, whose output the failed test shows.
      fs.writeFileSync(
        path.join(root, "code/scaffold.py"),
        'MODULE = "def total(prices):\\n    return sum(prices)\\n"\nFLAG = 0\n',
      );
      writeTest(
        `${FIND_SOURCE}import subprocess, tempfile, unittest\nimport scaffold\n\n\nclass Scaffold(unittest.TestCase):\n` +
          "    def test_new_project(self):\n        with tempfile.TemporaryDirectory() as folder:\n" +
          '            Path(folder, "prices.py").write_text(scaffold.MODULE)\n' +
          '            Path(folder, "test_prices.py").write_text("import unittest\\nfrom prices import total\\n\\n\\nclass Total(unittest.TestCase):\\n    def test_total(self):\\n        self.assertEqual(total([1, 2]), 3)\\n")\n' +
          '            result = subprocess.run([sys.executable, "-m", "unittest"], cwd=folder, capture_output=True, text=True)\n' +
          "        self.assertEqual(result.returncode, scaffold.FLAG, result.stderr)\n\n\nunittest.main()\n",
      );
      const run = plant(
        [
          ["renames the function", "def total(", "def totals("],
          ["adds wrongly", "sum(prices)", "sum(prices) + 1"],
          ["wants a failing project", "FLAG = 0", "FLAG = 1"],
        ],
        [],
        { source: "scaffold.py", test: "test_value.py" },
      );
      expect([run.status, run.lines], run.error).toEqual([
        0,
        [
          "CAUGHT renames the function: test_new_project [AssertionError] failed",
          "CAUGHT adds wrongly: test_new_project [AssertionError] failed",
          "CAUGHT wants a failing project: test_new_project [AssertionError] failed",
          "3 of 3 plants caught",
        ],
      ]);
    });

    python("and a run inside a test belongs to that test", () => {
      writeTest(
        PY_TEST.replace(
          "class Value",
          "class Demo(unittest.TestCase):\n    def runTest(self):\n        self.assertEqual(double(1), 2)\n\n\nclass Value",
        )
          .replace(
            "        self.assertEqual(double(3), 6)",
            "        demo = unittest.TextTestRunner().run(Demo())\n        self.assertEqual([len(demo.failures), double(3)], [0, 6])",
          )
          .replace("unittest.main()", 'unittest.main(argv=["", "Value"])'),
      );
      const run = plant(
        [PY_TRIPLED, ["relabels", "n={number}", "N={number}"]],
        [],
        py,
      );
      expect([run.status, run.lines], run.error).toEqual([
        1,
        [
          "CAUGHT triples: test_double [AssertionError] failed",
          "MISSED relabels",
          "1 of 2 plants caught",
        ],
      ]);
    });

    python("and a runner of the file's own gives its result too", () => {
      writeTest(
        PY_TEST.replace(
          "unittest.main()",
          "class Silent:\n    def run(self, suite):\n        return suite.run(unittest.TestResult())\n\n\nunittest.main(testRunner=Silent())",
        ),
      );
      const run = plant([PY_TRIPLED], [], py);
      expect([run.status, run.lines], run.error).toEqual(caught);
    });

    // None of these uses unittest's own runner, and none sets an exit code.
    const TESTS =
      "tests = unittest.defaultTestLoader.loadTestsFromTestCase(Value)\n";
    const OWN_RESULT =
      "class Own:\n    shouldStop = False\n    failed = 0\n    def startTest(self, test): pass\n    def stopTest(self, test): pass\n    def addSuccess(self, test): pass\n    def addFailure(self, test, error): self.failed += 1\n";
    for (const [label, main] of [
      [
        "calls the suite and keeps objects of its own",
        `class Own(unittest.TestResult):\n    def addFailure(self, test, error):\n        self.failures.append((object(), ""))\n\n\n${TESTS}tests(Own())\n`,
      ],
      [
        "has a suite that hands on what other processes report",
        `class Own(unittest.TestSuite):\n    def run(self, result):\n        for test in self:\n            result.startTest(test)\n            if double(3) != 6:\n                result.addFailure(test, (AssertionError, AssertionError("told"), None))\n\n\n${TESTS}Own([Value("test_double")])(unittest.TestResult())\n`,
      ],
      [
        "runs each test by itself",
        'result = unittest.TestResult()\nfor _ in range(1100):\n    Value("test_double").run(result)\n',
      ],
      [
        "has a result that isn't unittest's",
        `${OWN_RESULT}    def wasSuccessful(self): return self.failed == 0\n\n\n${TESTS}tests.run(Own())\n`,
      ],
      [
        "has a result without a verdict",
        `${OWN_RESULT}\n\n${TESTS}tests.run(Own())\n`,
      ],
      [
        "reports a suite as failed",
        `${OWN_RESULT}\n\nclass Prepared(unittest.TestSuite):\n    def run(self, result):\n        if double(3) != 6:\n            result.addFailure(self, "not ready")\n        return super().run(result)\n\n\nPrepared([Value("test_double")])(Own())\n`,
      ],
      [
        "has tests that need their own setUp for a name",
        'class Named(Value):\n    def setUp(self):\n        self.name = "test_double"\n    def id(self):\n        return self.name\n\n\nNamed("test_double").run(unittest.TestResult())\n',
      ],
      [
        "allows a known failure",
        'class Known(Value):\n    def test_known(self):\n        self.fail("known")\n\n\nclass Own(unittest.TestResult):\n    def addFailure(self, test, error):\n        if "test_known" not in test.id():\n            super().addFailure(test, error)\n\n\nunittest.defaultTestLoader.loadTestsFromTestCase(Known).run(Own())\n',
      ],
      ...[
        " (0.5, {double(3)})",
        "(0.5, {double(3)})",
        "[0.5, {double(3)}]",
      ].map(
        (values) =>
          [
            `names its tests such as "test_double${values}"`,
            `class Named(Value):\n    def id(self):\n        return f"{super().id()}${values}"\n\n\nNamed("test_double").run(unittest.TestResult())\n`,
          ] as const,
      ),
      [
        "calls a test that has a run of its own",
        'class Own(Value):\n    def run(self, result):\n        result.startTest(self)\n        if double(3) != 6:\n            result.addFailure(self, (AssertionError, AssertionError("told"), None))\n\n\nOwn("test_double")(unittest.TestResult())\n',
      ],
      [
        "names its tests after a path in the copy",
        'class Named(Value):\n    def id(self):\n        return f"{__file__}.test_double"\n\n\nNamed("test_double").run(unittest.TestResult())\n',
      ],
      [
        // The plant that only relabels makes one test fewer run, and none of them fails.
        "gives each test a run of its own, as pytest does",
        'from value import label\n\n\nclass Both(Value):\n    def test_zero(self):\n        self.assertEqual(double(0), 0)\n\n\nBoth("test_double").run(unittest.TestResult())\nfor _ in range(label(1).count("n") + 1):\n    Both("test_zero").run(unittest.TestResult())\n',
      ],
      [
        "first runs a suite to see it fail",
        'class Demo(unittest.TestCase):\n    def test_demo(self):\n        self.fail("as it should")\n\n\nDemo("test_demo").run(unittest.TestResult())\nunittest.main(argv=["", "Value"])\n',
      ],
    ] as const) {
      python(`and so does a runner that ${label}`, () => {
        writeTest(PY_TEST.replace("unittest.main()", main));
        const run = plant(
          [PY_TRIPLED, ["relabels", "n={number}", "N={number}"]],
          [],
          py,
        );
        expect([run.status, run.lines], run.error).toEqual([
          1,
          [
            "CAUGHT triples: test_double [AssertionError] failed",
            "MISSED relabels",
            "1 of 2 plants caught",
          ],
        ]);
      });
    }

    python(
      "and a failed setUpClass or tearDownModule counts when the file runs its suite",
      () => {
        for (const [name, from, to] of [
          [
            "setUpClass",
            "    def test_double",
            "    @classmethod\n    def setUpClass(cls):\n        cls.six = {6: 6}[double(3)]\n\n    def test_double",
          ],
          [
            "tearDownModule",
            "        self.assertEqual(double(3), 6)\n",
            "        self.assertTrue(double(3))\n\n\ndef tearDownModule():\n    {6: 6}[double(3)]\n",
          ],
        ] as const) {
          writeTest(
            PY_TEST.replace(from, () => to).replace(
              "unittest.main()",
              `${TESTS}tests.run(unittest.TestResult())`,
            ),
          );
          const run = plant([PY_TRIPLED], [], py);
          expect([run.status, run.lines], run.error).toEqual([
            0,
            [
              `CAUGHT triples: ${name} [KeyError] failed, but not at an assertion`,
              "1 of 1 plants caught, 1 of them not at an assertion",
            ],
          ]);
        }
      },
    );

    python("and a subtest that passes is no failed test", () => {
      writeTest(
        PY_TEST.replace(
          "        self.assertEqual(double(3), 6)",
          "        for number in (0, 3):\n            with self.subTest(number):\n                self.assertEqual(double(number), number + number)",
        ).replace(
          "unittest.main()",
          "unittest.main(exit=False)\nsys.exit(double(1) != 2)",
        ),
      );
      const run = plant(
        [
          PY_TRIPLED,
          ["breaks a later step", "number * 2", "number * (2 + (number == 1))"],
        ],
        [],
        py,
      );
      expect([run.status, run.lines], run.error).toEqual([
        1,
        [
          "CAUGHT triples: test_double [AssertionError] failed",
          expect.stringMatching(
            /^CRASHED breaks a later step: no failed test was named, /,
          ),
          "1 of 2 plants caught",
        ],
      ]);
    });

    python(
      "and a test that a runner makes up for a broken file is none",
      () => {
        // The class or the id of such a test tells it from the real one. The first runner makes a class, the second gives
        // that class the real test's id, as Twisted can, and the third wraps each test in the same class, as nose does.
        const WRAPPED =
          'class Wrapped(unittest.TestCase):\n    def __init__(self, test):\n        super().__init__("runTest")\n        self.test = test\n    def id(self):\n        return self.test.id()\n    def runTest(self):\n        self.test.debug()\n';
        for (const [before, broken, main] of [
          ["", "", "unittest.main()"],
          [
            "",
            '    Broken.id = lambda self: "__main__.Value.test_double"\n',
            "unittest.main()",
          ],
          [
            WRAPPED,
            "    Value = Broken\n",
            'result = unittest.TestResult()\nWrapped(Value("test_double")).run(result)\nsys.exit(not result.wasSuccessful())',
          ],
        ] as const) {
          writeTest(
            `${FIND_SOURCE}import unittest\n${before}try:\n    from value import double\n    class Value(unittest.TestCase):\n        def test_double(self):\n            self.assertEqual(double(3), 6)\n` +
              `except SyntaxError as error:\n    def fail(self, error=error):\n        raise error\n    Broken = type("Broken", (unittest.TestCase,), {"test_double": fail})\n${broken}${main}\n`,
          );
          const run = plant(
            [
              PY_TRIPLED,
              ["plant", "def double(number):", "def double(number:"],
            ],
            [],
            py,
          );
          expect([run.status, run.lines], run.error).toEqual([
            1,
            [
              "CAUGHT triples: test_double [AssertionError] failed",
              expect.stringMatching(
                /^CRASHED plant: no failed test was named, /,
              ),
              "1 of 2 plants caught",
            ],
          ]);
        }
      },
    );

    python(
      "and a generated test counts under the name that a mistake gives it",
      () => {
        writeTest(
          PY_TEST.replace(
            "unittest.main()",
            'setattr(Value, f"test_{double(3)}", Value.test_double)\ndel Value.test_double\nunittest.main()',
          ),
        );
        const run = plant([PY_TRIPLED], [], py);
        expect([run.status, run.lines], run.error).toEqual([
          0,
          [
            "CAUGHT triples: test_9 [AssertionError] failed",
            "1 of 1 plants caught",
          ],
        ]);
      },
    );

    python("and a dot or a bracket in a name stays out of the way", () => {
      for (const [main, name] of [
        [
          'setattr(Value, "test_a.json", Value.test_double)\ndel Value.test_double',
          "test_a.json",
        ],
        ['Value = type("Value[0.5]", (Value,), {})', "test_double"],
      ] as const) {
        writeTest(
          PY_TEST.replace("unittest.main()", `${main}\nunittest.main()`),
        );
        const run = plant([PY_TRIPLED], [], py);
        expect([run.status, run.lines], run.error).toEqual([
          0,
          [
            `CAUGHT triples: ${name} [AssertionError] failed`,
            "1 of 1 plants caught",
          ],
        ]);
      }
    });

    python("and a test that passes when it is run again has not failed", () => {
      writeTest(
        PY_TEST.replace(
          "unittest.main()",
          "class Flaky(Value):\n    tries = 0\n    def test_double(self):\n        Flaky.tries += 1\n        if Flaky.tries == 1:\n            super().test_double()\n\n\n" +
            'passed = False\nwhile not passed:\n    result = unittest.TestResult()\n    Flaky("test_double").run(result)\n    passed = result.wasSuccessful()\n',
        ),
      );
      const run = plant([PY_TRIPLED], [], py);
      expect([run.status, run.lines], run.error).toEqual([
        1,
        ["MISSED triples", "0 of 1 plants caught"],
      ]);
    });

    python("and the tests can replace what the reporter writes with", () => {
      writeTest(
        `import builtins\nfrom unittest import mock\nbuiltins.print = lambda *words, **options: None\n${PY_TEST.replace(
          "    def test_double",
          '    def setUp(self):\n        for name in ("builtins.open", "os.open", "os.write", "json.dumps"):\n            patch = mock.patch(name)\n            patch.start()\n            self.addCleanup(patch.stop)\n\n    def test_double',
        )}`,
      );
      const run = plant([PY_TRIPLED], [], py);
      expect([run.status, run.lines], run.error).toEqual(caught);
    });

    python("and a run that the code ends early has not passed", () => {
      const inFixture = PY_TEST.replace(
        "    def test_double",
        "    @classmethod\n    def setUpClass(cls):\n        double(1)\n\n    def test_double",
      );
      for (const test of [PY_TEST, inFixture]) {
        writeTest(test);
        const run = plant(
          [["plant", LOGS, "import os\n    os._exit(0)"]],
          [],
          py,
        );
        expect([run.status, run.lines], run.error).toEqual(crashed);
      }
    });

    python("and each of several runs names its own failed tests", () => {
      writeTest(
        `${PY_TEST.replace("unittest.main()", "")}class Label(unittest.TestCase):\n    def test_label(self):\n        self.assertEqual(double(1), 2)\n\n\n` +
          'first = unittest.main(exit=False, argv=["", "Value"]).result\nsecond = unittest.main(exit=False, argv=["", "Label"]).result\nsys.exit(not (first.wasSuccessful() and second.wasSuccessful()))\n',
      );
      const run = plant([PY_TRIPLED], [], py);
      expect([run.status, run.lines], run.error).toEqual([
        0,
        [
          "CAUGHT triples: test_double [AssertionError], test_label [AssertionError] failed",
          "1 of 1 plants caught",
        ],
      ]);
      // The first run can't load its file, which takes nothing from the second.
      fs.writeFileSync(
        path.join(root, "code/test_label.py"),
        "import unittest\nfrom value import label\n\n\nclass Label(unittest.TestCase):\n    def test_label(self):\n        self.assertTrue(label(1))\n",
      );
      writeTest(
        `${PY_TEST.replace("unittest.main()", "").replace("double(3), 6", 'value.label(3), "n=3"').replace("from value import double", "import value")}` +
          'unittest.main(module=None, exit=False, argv=["", "test_label"])\nunittest.main(exit=False, argv=["", "Value"])\n',
      );
      const renamed = plant([["renames", "def label(", "def tag("]], [], py);
      expect([renamed.status, renamed.lines], renamed.error).toEqual([
        0,
        [
          "CAUGHT renames: test_double [AttributeError] failed, but not at an assertion",
          "1 of 1 plants caught, 1 of them not at an assertion",
        ],
      ]);
    });
  });
});

// Each of these tests copies Vitest's packages for several runs.
describe("a test file for Vitest", () => {
  const manifestOf = Schema.decodeSync(
    Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
    { onExcessProperty: "error" },
  );
  // Large packages that a test run does without.
  const UNUSED =
    /^(?:@testing-library\/.*|fsevents|lightningcss|oxfmt|oxlint|tsrs|yuku)$/;

  // Copies packages and all that they need from this repository into the project.
  const install = (...names: ReadonlyArray<string>) => {
    const wanted = new Set(names);
    for (const name of wanted) {
      const from = path.join(REPO, "node_modules", name);
      if (UNUSED.test(name) || !fs.existsSync(from)) continue;
      fs.cpSync(from, path.join(root, "node_modules", name), {
        recursive: true,
      });
      const manifest = manifestOf(
        fs.readFileSync(path.join(from, "package.json"), "utf8"),
      );
      for (const field of ["dependencies", "optionalDependencies"]) {
        for (const needed of Object.keys(manifest[field] ?? {})) {
          wanted.add(needed);
        }
      }
    }
    fs.writeFileSync(
      path.join(root, "package.json"),
      '{"name":"sample","type":"module"}\n',
    );
  };
  const VITEST = ["vitest", "vite"];
  const VITE_PLUS = ["vite-plus"];

  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  const testFrom = (module: string) => TEST.replace("bun:test", module);
  const caught = [
    0,
    ["CAUGHT triples: doubles [AssertionError] failed", "1 of 1 plants caught"],
  ];

  for (const [module, packages, manager] of [
    ["vitest", VITEST, undefined],
    ["vite-plus/test", VITE_PLUS, "vite-plus"],
    ["@effect/vitest", VITE_PLUS, "vite-plus"],
  ] as const) {
    test(`a file that imports ${module} runs on Bun with ${packages[0] ?? ""}`, () => {
      install(...packages);
      if (module === "@effect/vitest") {
        // A stand-in, because the real package also needs Effect in the project.
        write(
          "node_modules/@effect/vitest/package.json",
          '{"name":"@effect/vitest","type":"module","exports":"./index.js"}',
        );
        write(
          "node_modules/@effect/vitest/index.js",
          'export * from "vitest";\n',
        );
      }
      // vp sets NODE_PACKAGE_MANAGER.
      write(
        "code/value.test.ts",
        `import { describe, expect, test } from "${module}";\nimport { double } from "./value.ts";\n` +
          'describe("numbers", () => {\n' +
          '  test("doubles\\n  a number", () => { expect(double(3)).toBe(6); });\n' +
          '  test("runs on Bun", () => { expect(typeof Bun).toBe("object"); });\n' +
          `  test("runs with the right program", () => { expect(process.env["NODE_PACKAGE_MANAGER"]).toBe(${String(JSON.stringify(manager))}); });\n` +
          '  test.skip("is skipped", () => {});\n});\n',
      );
      // Vitest takes the path of TEST as a part of a path, so it runs this file too.
      write(
        "more/code/value.test.ts",
        `import { expect, test } from "${module}";\nimport { double } from "../../code/value.ts";\n` +
          'test("belongs to another file", () => { expect(double(3)).toBe(6); });\n',
      );
      const run = plant([TRIPLED, ["relabels", "n=${n}", "N=${n}"]], [root]);
      expect([run.status, run.lines], run.error).toEqual([
        1,
        [
          "CAUGHT triples: numbers > doubles a number [AssertionError] failed",
          "MISSED relabels",
          "1 of 2 plants caught",
        ],
      ]);
    });
  }

  test("a Vitest run that fails without a failed test is crashed, and the line says why", () => {
    install(...VITEST);
    write("code/value.ts", `${SOURCE}export const ready = () => true;\n`);
    write(
      "code/value.test.ts",
      testFrom("vitest")
        .replace("{ expect", "{ beforeAll, expect")
        .replace("{ double }", "{ double, ready }") +
        "beforeAll(() => { ready(); });\n",
    );
    const after = (code: string) => ["n * 2;\n", `n * 2;\n${code}\n`];
    const run = plant(
      [
        ["does not load", ...after('throw new Error("broken");')],
        ["is no code", "n * 2", "n * * 2"],
        ["exits", ...after("process.exit(0);")],
        [
          "fails outside a test",
          ...after(
            'setTimeout(() => { throw new Error("late"); }, 0);\nawait new Promise((done) => setTimeout(done, 50));',
          ),
        ],
        ["hook throws", "=> true", '=> { throw new Error("down"); }'],
        // Ends Vitest itself, which started the process that runs the test.
        [
          "ends Vitest",
          ...after(
            'process.kill(process.ppid, "SIGKILL");\nawait new Promise(() => {});',
          ),
        ],
      ],
      [root],
    );
    expect(run.status, run.error).toBe(1);
    const expectedLines: ReadonlyArray<RegExp> = [
      /^CRASHED does not load: .*no failed test was named, .*: broken$/u,
      /^CRASHED is no code: .*no failed test was named, /u,
      /^CRASHED exits: .*no failed test was named, .*process\.exit/u,
      /^CRASHED fails outside a test: .*no failed test was named, .*: late$/u,
      /^CRASHED hook throws: .*no failed test was named, .*: down$/u,
      /^CRASHED ends Vitest: .*Vitest ended early, /u,
      /^0 of 6 plants caught$/u,
    ];
    expect(run.lines, run.error).toHaveLength(expectedLines.length);
    for (const [index, pattern] of expectedLines.entries()) {
      expect(run.lines[index], run.error).toMatch(pattern);
    }
  });

  test("an unchanged copy in which no test runs stops the tool, and so does one that fails", () => {
    install(...VITEST);
    const file = testFrom("vitest");
    for (const [text, args, reason] of [
      [file.replaceAll("test(", "test.skip("), [], "No tests ran: "],
      [file, ["-t", "absent"], "No tests ran: "],
      [file, ["--exclude=**/*", "--passWithNoTests"], "No tests ran: "],
      [file, ["--exclude=**/*"], "No test files found"],
      ['import "vitest";\n', [], "No test suite found"],
      [file.replace("toBe(6)", "toBe(7)"), [], "the unchanged copy fails"],
    ] as const) {
      write("code/value.test.ts", text);
      const run = plant([TRIPLED], [root, "--", ...args]);
      expect([run.status, run.lines], run.error).toEqual([2, []]);
      expect(run.error).toContain(reason);
    }
  });

  test("a file for Vitest needs it in ROOT, and one that also imports bun:test stays with bun test", () => {
    write("code/value.test.ts", testFrom("vitest"));
    const without = plant([TRIPLED], [root]);
    expect([without.status, without.lines]).toEqual([2, []]);
    expect(without.error).toContain("holds vite-plus or vitest");
    write(
      "code/value.test.ts",
      `import { vi } from "vitest";\n${TEST}vi.fn();\n`,
    );
    const both = plant([TRIPLED], [root]);
    expect([both.status, both.lines], both.error).toEqual(caught);
    // Neither a type nor text is an import.
    write(
      "code/value.test.ts",
      `import type { Mock } from "vitest";\n${TEST.replace('import { expect, test } from "bun:test";\n', "")}// import "vitest";\nexport type Mocked = Mock;\n`,
    );
    const typed = plant([TRIPLED], [root]);
    expect([typed.status, typed.lines], typed.error).toEqual(caught);
  });

  test("the arguments after two dashes reach Vitest, also another report", () => {
    install(...VITEST);
    const written = path.join(base, "written.xml");
    write(
      "code/value.test.ts",
      `${testFrom("vitest")}test("is left out", () => { expect(double(3)).toBe(6); });\n`,
    );
    const run = plant(
      [TRIPLED],
      [
        root,
        "--",
        "-t",
        "doubles",
        "--reporter=junit",
        `--outputFile=${written}`,
      ],
      { flags: OUT },
    );
    expect([run.status, run.lines], run.error).toEqual(caught);
    expect(fs.readFileSync(written, "utf8")).toContain("<testsuites");
  });

  test("the caches that Vitest left in the original hide no plant and stay as they were", () => {
    install(...VITEST);
    write("code/value.test.ts", testFrom("vitest"));
    const own = Bun.spawnSync(
      [
        process.execPath,
        "--bun",
        "node_modules/vitest/vitest.mjs",
        "run",
        "code/value.test.ts",
      ],
      { cwd: root, stdout: "ignore", stderr: "pipe" },
    );
    expect(own.exitCode, own.stderr.toString()).toBe(0);
    const caches = () =>
      [".vite", ".vitest-cache"].flatMap((name) => {
        const folder = path.join(root, "node_modules", name);
        return fs
          .readdirSync(folder, { recursive: true, encoding: "utf8" })
          .sort()
          .map((file) => {
            const found = path.join(folder, file);
            return `${found} ${String(fs.statSync(found).mtimeMs)} ${fs.statSync(found).isFile() ? fs.readFileSync(found, "utf8") : ""}`;
          });
      });
    const before = caches();
    expect(before.length).toBeGreaterThan(2);
    const run = plant([TRIPLED], [root]);
    expect([run.status, run.lines], run.error).toEqual(caught);
    expect(caches()).toEqual(before);
  });

  unix(
    "a stopped run is caught by a test that failed before, and Vitest's processes end",
    async () => {
      install(...VITEST);
      const started = path.join(base, "started");
      write(
        "code/value.test.ts",
        `${testFrom("vitest")}test("answers", async () => {\n  if (double(3) === 6) return;\n  ${hang(started)}}, 120_000);\n`,
      );
      const run = await plantWith(
        [TRIPLED],
        { limitSeconds: 10 },
        { root, flags: OUT },
      );
      expect([run.status, run.lines.slice(1)]).toEqual([
        0,
        [
          "CAUGHT triples: doubles [AssertionError] failed, and the run was stopped because it took more than 10 s",
          "1 of 1 plants caught",
        ],
      ]);
      for (const pid of await startedPids(started)) {
        expect(await ended(pid)).toBe(true);
      }
    },
  );

  test("Oxlint reads .oxlintrc.json in a test that vp runs and in a tool that vp started", () => {
    install(...VITE_PLUS);
    write(".oxlintrc.json", '{ "rules": { "no-console": "error" } }\n');
    for (const module of ["vite-plus/test", "bun:test"]) {
      write(
        "code/value.test.ts",
        `import { expect, test } from "${module}";\n` +
          'test("lints", () => {\n' +
          `  const done = Bun.spawnSync([process.execPath, ${JSON.stringify(path.join(REPO, "node_modules/oxlint/bin/oxlint"))}, "code/value.ts"]);\n` +
          "  expect(done.exitCode, done.stdout.toString()).toBe(0);\n}, 30_000);\n",
      );
      const run = plant(
        [["prints", "n * 2;\n", "n * 2;\nconsole.log(1);\n"]],
        [root],
        { env: { VP_VERSION: "1.0.0" } },
      );
      expect([run.status, run.lines], run.error).toEqual([
        0,
        [
          "CAUGHT prints: lints [AssertionError] failed",
          "1 of 1 plants caught",
        ],
      ]);
    }
  });
});

describe("multi-file isolation and copy-on-write snapshots", () => {
  test("rejects root-escaping, absolute, empty, and missing per-fault file paths", () => {
    const outside = path.join(base, "outside.ts");
    fs.writeFileSync(outside, "export const x = 1;\n");
    for (const badPath of [
      "../outside.ts",
      outside,
      "",
      "code/does-not-exist.ts",
    ]) {
      const run = plant([["bad", "1", "2", badPath]], [root]);
      expect([run.status, run.lines]).toEqual([2, []]);
      expect(fs.readFileSync(outside, "utf8")).toBe("export const x = 1;\n");
    }
  });

  unix(
    "rejects escaping symlinks (relative and absolute) while allowing internal symlinks",
    () => {
      const outside = path.join(base, "secret.ts");
      fs.writeFileSync(outside, "export const secret = 1;\n");

      const relEscape = path.join(root, "code/rel-escape.ts");
      fs.symlinkSync("../../secret.ts", relEscape);
      const relRun = plant([TRIPLED], [root]);
      expect([relRun.status, relRun.lines]).toEqual([2, []]);
      expect(relRun.error).toContain("escaping symlink");
      expect(fs.readFileSync(outside, "utf8")).toBe(
        "export const secret = 1;\n",
      );
      fs.rmSync(relEscape);

      const absEscape = path.join(root, "code/abs-escape.ts");
      fs.symlinkSync(path.join(root, "code/value.ts"), absEscape);
      const absRun = plant([TRIPLED], [root]);
      expect([absRun.status, absRun.lines]).toEqual([2, []]);
      expect(absRun.error).toContain("escaping symlink");
      fs.rmSync(absEscape);

      const internalLink = path.join(root, "code/alias.ts");
      fs.symlinkSync("./value.ts", internalLink);
      const okRun = plant(
        [["via-link", "n * 2", "n * 3", "code/alias.ts"]],
        [root],
      );
      expect([okRun.status, okRun.lines], okRun.error).toEqual([
        0,
        [
          "CAUGHT via-link: doubles [AssertionError] failed",
          "1 of 1 plants caught",
        ],
      ]);
      expect(fs.readFileSync(path.join(root, "code/value.ts"), "utf8")).toBe(
        SOURCE,
      );
    },
  );

  test("dependency write in one run neither changes source nor leaks into the next copy", () => {
    const depDir = path.join(root, "node_modules/dep");
    fs.mkdirSync(depDir, { recursive: true });
    const depFile = path.join(depDir, "state.txt");
    fs.writeFileSync(depFile, "clean\n");
    const extraSource = "export const triple = (n: number) => n * 3;\n";
    fs.writeFileSync(path.join(root, "code/extra.ts"), extraSource);

    const depMutatingTest =
      'import { expect, test } from "bun:test";\n' +
      'import * as fs from "node:fs";\n' +
      'import * as path from "node:path";\n' +
      'import { double } from "./value.ts";\n' +
      'import { triple } from "./extra.ts";\n' +
      'const statePath = path.join(import.meta.dir, "../node_modules/dep/state.txt");\n' +
      'test("dep starts clean and write is isolated", () => {\n' +
      '  expect(fs.readFileSync(statePath, "utf8")).toBe("clean\\n");\n' +
      '  fs.writeFileSync(statePath, "mutated\\n");\n' +
      "  expect(double(3)).toBe(6);\n" +
      "});\n" +
      'test("triples", () => expect(triple(3)).toBe(9));\n';
    fs.writeFileSync(path.join(root, "code/value.test.ts"), depMutatingTest);

    const run = plant(
      [TRIPLED, ["quadruples", "n * 3", "n * 4", "code/extra.ts"]],
      [root],
    );
    expect([run.status, run.lines], run.error).toEqual([
      0,
      [
        "CAUGHT triples: dep starts clean and write is isolated [AssertionError] failed",
        "CAUGHT quadruples: triples [AssertionError] failed",
        "2 of 2 plants caught",
      ],
    ]);
    expect(fs.readFileSync(depFile, "utf8")).toBe("clean\n");
    expect(fs.readFileSync(path.join(root, "code/value.ts"), "utf8")).toBe(
      SOURCE,
    );
    expect(fs.readFileSync(path.join(root, "code/extra.ts"), "utf8")).toBe(
      extraSource,
    );
  });

  test("failed runs leave no scratch folders behind and keep sources intact", () => {
    const isolatedTmp = path.join(base, "isolated-tmp");
    fs.mkdirSync(isolatedTmp, { recursive: true });
    const tmpEnv = {
      TMPDIR: isolatedTmp,
      TEMP: isolatedTmp,
      TMP: isolatedTmp,
    };

    const missedRun = plant([["relabels", "n=${n}", "N=${n}"]], [root], {
      env: tmpEnv,
    });
    expect(missedRun.status).toBe(1);
    expect(fs.readdirSync(isolatedTmp)).toEqual([]);

    fs.writeFileSync(
      path.join(root, "code/value.ts"),
      SOURCE.replace("n * 2", "n * 5"),
    );
    const failedBaseline = plant([TRIPLED], [root], { env: tmpEnv });
    expect(failedBaseline.status).toBe(2);
    expect(fs.readdirSync(isolatedTmp)).toEqual([]);
    expect(fs.readFileSync(path.join(root, "code/value.ts"), "utf8")).toBe(
      SOURCE.replace("n * 2", "n * 5"),
    );
  });

  test("cloneSnapshot produces independent copies for both CoW and full-copy fallback", async () => {
    const snap = path.join(base, "snap");
    fs.mkdirSync(path.join(snap, "sub"), { recursive: true });
    fs.writeFileSync(path.join(snap, "sub/dep.txt"), "original\n");

    for (const initialSupported of [true, false]) {
      const cowState = { supported: initialSupported };
      const dest = path.join(base, `clone-${String(initialSupported)}`);
      await Effect.runPromise(cloneSnapshot(snap, dest, cowState));
      fs.writeFileSync(path.join(dest, "sub/dep.txt"), "changed\n");
      expect(fs.readFileSync(path.join(snap, "sub/dep.txt"), "utf8")).toBe(
        "original\n",
      );
    }
  });

  test.skipIf(process.platform !== "darwin")(
    "macOS clones a folder with one call, and a refused call leaves a full copy",
    async () => {
      const snap = path.join(base, "snap");
      fs.mkdirSync(path.join(snap, "sub"), { recursive: true });
      fs.writeFileSync(path.join(snap, "sub/tool"), "original\n", {
        mode: 0o755,
      });
      fs.symlinkSync("sub/tool", path.join(snap, "alias"));
      const taken = path.join(base, "taken");
      fs.mkdirSync(taken);
      fs.writeFileSync(path.join(taken, "old"), "");

      for (const [dest, supported] of [
        [path.join(base, "free é"), true],
        // macOS clones a folder only to a new path.
        [taken, false],
      ] as const) {
        const cowState = { supported: true };
        await Effect.runPromise(cloneSnapshot(snap, dest, cowState));
        expect(cowState).toEqual({ supported });
        expect(fs.readdirSync(dest).sort()).toEqual(["alias", "sub"]);
        expect(fs.readlinkSync(path.join(dest, "alias"))).toBe("sub/tool");
        expect(fs.readFileSync(path.join(dest, "sub/tool"), "utf8")).toBe(
          "original\n",
        );
        expect(fs.statSync(path.join(dest, "sub/tool")).mode & 0o777).toBe(
          0o755,
        );
      }
    },
  );

  unix(
    "cloneSnapshot fallback and plant accept internal relative symlinks when TMPDIR traverses a symlink",
    async () => {
      const realTmp = path.join(base, "real-tmp");
      const linkTmp = path.join(base, "link-tmp");
      fs.mkdirSync(realTmp, { recursive: true });
      fs.symlinkSync(realTmp, linkTmp);

      const snap = path.join(realTmp, "snap-sym");
      fs.mkdirSync(path.join(snap, "code"), { recursive: true });
      fs.writeFileSync(
        path.join(snap, "code/value.ts"),
        "export const v = 1;\n",
      );
      fs.symlinkSync("./value.ts", path.join(snap, "code/alias.ts"));

      const viaSymlinkSnap = path.join(linkTmp, "snap-sym");
      const dest = path.join(base, "dest-sym");
      await Effect.runPromise(
        cloneSnapshot(viaSymlinkSnap, dest, { supported: false }),
      );
      expect(
        fs.lstatSync(path.join(dest, "code/alias.ts")).isSymbolicLink(),
      ).toBe(true);
      expect(fs.readlinkSync(path.join(dest, "code/alias.ts"))).toBe(
        "./value.ts",
      );

      fs.mkdirSync(
        path.join(root, "node_modules/.bun/dep@1.0.0/node_modules/dep"),
        {
          recursive: true,
        },
      );
      fs.writeFileSync(
        path.join(
          root,
          "node_modules/.bun/dep@1.0.0/node_modules/dep/index.js",
        ),
        "module.exports = 1;\n",
      );
      fs.symlinkSync(
        ".bun/dep@1.0.0/node_modules/dep",
        path.join(root, "node_modules/dep"),
      );
      const symlinkTmpEnv = {
        TMPDIR: linkTmp,
        TEMP: linkTmp,
        TMP: linkTmp,
      };
      const r = plant([TRIPLED], [root], { env: symlinkTmpEnv });
      expect(r.status, r.error).toBe(0);
      expect(r.lines.join("\n")).toContain("1 of 1 plants caught");
    },
  );
});
