import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { splitLines } from "../src/stdio.ts";

const SCRIPT = path.resolve(import.meta.dirname, "../src/plant.ts");
const { platform } = process;
const linux = platform === "linux" ? test : test.skip;
const sandboxed = platform === "win32" ? test.skip : test;

let base = "";
let root = "";

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "plant-box-")));
  root = path.join(base, "project");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "value.ts"), "export const value = 1;\n");
  fs.writeFileSync(
    path.join(base, "plants.json"),
    '[["another value", "value = 1", "value = 2"]]',
  );
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

// Writes a test whose body is this code, with a check of the value after it.
const writeTest = (body: string) => {
  fs.writeFileSync(
    path.join(root, "value.test.ts"),
    'import { expect, test } from "bun:test";\nimport * as fs from "node:fs";\nimport { value } from "./value.ts";\n' +
      `test("holds", async () => {\n${body}\n  expect(value).toBe(1);\n});\n`,
  );
};

const command = (options: ReadonlyArray<string>) => [
  process.execPath,
  "--no-env-file",
  SCRIPT,
  ...options,
  "value.ts",
  "value.test.ts",
  path.join(base, "plants.json"),
  root,
];

const plant = (
  body: string,
  options: ReadonlyArray<string> = [],
  env: Readonly<Record<string, string | undefined>> = {},
) => {
  writeTest(body);
  const done = Bun.spawnSync(command(options), {
    cwd: root,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    status: done.exitCode,
    lines: splitLines(done.stdout.toString()),
    error: done.stderr.toString(),
  };
};

const CAUGHT = [
  0,
  [
    "CAUGHT another value: holds [AssertionError] failed",
    "1 of 1 plants caught",
  ],
];

describe("a run in the sandbox", () => {
  sandboxed(
    "it can write to its copy and its own HOME and temporary folder",
    () => {
      const run = plant(
        `
  fs.writeFileSync("made", "");
  fs.writeFileSync(process.env["HOME"] + "/made", "");
  fs.writeFileSync(require("node:os").tmpdir() + "/made", "");
  expect(fs.readdirSync(process.env["HOME"] ?? "")).toContain("made");
  expect(process.env["HOME"]).not.toBe(${JSON.stringify(process.env["HOME"])});
  expect(process.env["XDG_CONFIG_HOME"]).toBeUndefined();`,
        [],
        { XDG_CONFIG_HOME: path.join(base, "config") },
      );
      expect([run.status, run.lines], run.error).toEqual(CAUGHT);
      expect(fs.existsSync(path.join(root, "made"))).toBe(false);
    },
  );

  // The folder of the tests is a temporary one, which the sandbox replaces, so these use one beside the engine.
  const outside = path.resolve(import.meta.dirname, "..");

  sandboxed(
    "it can't change a file elsewhere, and without a sandbox it can",
    () => {
      const file = path.join(outside, `sandbox-probe-${String(process.pid)}`);
      const body = `  try { fs.writeFileSync(${JSON.stringify(file)}, "changed"); } catch {}`;
      fs.writeFileSync(file, "mine");
      try {
        const run = plant(body);
        expect([run.status, run.lines], run.error).toEqual(CAUGHT);
        expect(fs.readFileSync(file, "utf8")).toBe("mine");
        expect(plant(body, ["--no-sandbox"]).status).toBe(0);
        expect(fs.readFileSync(file, "utf8")).toBe("changed");
      } finally {
        fs.rmSync(file);
      }
    },
  );

  sandboxed(
    "it reaches a server of this machine only with --network",
    async () => {
      using server = Bun.serve({ port: 0, fetch: () => new Response("here") });
      const body = `
  const answer = await fetch("http://127.0.0.1:${String(server.port)}/").then((r) => r.text(), () => "none");
  fs.appendFileSync(1, "answer=" + answer + "\\n");
  expect(answer).toBe("here");`;
      writeTest(body);
      const run = async (...options: ReadonlyArray<string>) => {
        const done = Bun.spawn(command(options), {
          cwd: root,
          stdout: "pipe",
          stderr: "pipe",
        });
        const error = await new Response(done.stderr).text();
        return { status: await done.exited, error };
      };
      const closed = await run();
      expect(closed.status).toBe(2);
      expect(closed.error).toContain("answer=none");
      expect(closed.error).toContain("--network opens the network");
      const open = await run("--network");
      expect(open.status, open.error).toBe(0);
    },
  );

  sandboxed("it can't end a process outside", async () => {
    const other = Bun.spawn(["sleep", "60"]);
    const run = plant(
      `  try { process.kill(${String(other.pid)}, "SIGKILL"); } catch {}`,
    );
    // The signal that ended it is the first one that reached it.
    other.kill("SIGTERM");
    await other.exited;
    expect([run.status, run.lines], run.error).toEqual(CAUGHT);
    expect(other.signalCode).toBe("SIGTERM");
  });

  sandboxed(
    "it ends with all that it started when the tool is stopped",
    async () => {
      // A number of seconds that no other process here sleeps for.
      const seconds = `6${String(process.pid)}.5`;
      const sleeping = () =>
        Bun.spawnSync(["pgrep", "-f", `^sleep ${seconds}`]).exitCode === 0;
      writeTest(
        `  Bun.spawn(["sleep", "${seconds}"], { detached: ${String(platform === "linux")} });\n  await Bun.sleep(100_000);`,
      );
      const tool = Bun.spawn(command([]), {
        cwd: root,
        stdout: "ignore",
        stderr: "ignore",
      });
      while (!sleeping()) await Bun.sleep(50);
      tool.kill("SIGINT");
      expect(await tool.exited).toBe(130);
      while (sleeping()) await Bun.sleep(50);
    },
  );

  linux(
    "it sees no socket of a program that runs here, such as Docker's",
    () => {
      const run = plant(`
  for (const folder of ["/run", "/var/run"]) {
    const found = fs.existsSync(folder) ? fs.readdirSync(fs.realpathSync(folder)) : [];
    expect(found.filter((name) => name !== "shm" && name !== "systemd")).toEqual([]);
  }
  expect(fs.readdirSync("/tmp").filter((name) => name.startsWith("plant-box-"))).toEqual([${JSON.stringify(path.basename(base))}]);`);
      expect([run.status, run.lines], run.error).toEqual(CAUGHT);
    },
  );
});

describe("without a sandbox to run in", () => {
  // Holds the programs that the tool starts, except bwrap.
  const path_ = () => {
    const bin = path.join(base, "bin");
    fs.mkdirSync(bin);
    for (const program of ["cp", "true"]) {
      fs.symlinkSync(Bun.which(program) ?? "", path.join(bin, program));
    }
    return bin;
  };

  linux("a missing bwrap stops the tool, and --no-sandbox runs", () => {
    const PATH = path_();
    const run = plant("", [], { PATH });
    expect([run.status, run.lines]).toEqual([2, []]);
    expect(run.error).toContain("Install the package bubblewrap.");
    expect(run.error).toContain("--no-sandbox");
    const open = plant("", ["--no-sandbox"], { PATH });
    expect([open.status, open.lines], open.error).toEqual(CAUGHT);
  });

  linux(
    "a bwrap that this system refuses stops the tool with its reason",
    () => {
      const PATH = path_();
      fs.writeFileSync(
        path.join(PATH, "bwrap"),
        "#!/bin/sh\necho 'setting up uid map: Permission denied' >&2\nexit 1\n",
        { mode: 0o755 },
      );
      const run = plant("", [], { PATH });
      expect([run.status, run.lines]).toEqual([2, []]);
      expect(run.error).toContain(
        "The sandbox doesn't start here: setting up uid map: Permission denied",
      );
    },
  );

  linux("a bwrap that can't mount an overlay runs on full copies", () => {
    const PATH = path_();
    fs.writeFileSync(
      path.join(PATH, "bwrap"),
      `#!/bin/sh\nfor a in "$@"; do [ "$a" = --overlay ] && exit 1; done\nexec ${Bun.which("bwrap") ?? "bwrap"} "$@"\n`,
      { mode: 0o755 },
    );
    const run = plant('  fs.writeFileSync("made", "");', [], { PATH });
    expect([run.status, run.lines], run.error).toEqual(CAUGHT);
    expect(fs.existsSync(path.join(root, "made"))).toBe(false);
  });

  const windows = platform === "win32" ? test : test.skip;
  windows("Windows needs --no-sandbox", () => {
    const run = plant("");
    expect([run.status, run.lines]).toEqual([2, []]);
    expect(run.error).toContain("The tool knows no sandbox for this system.");
    expect(plant("", ["--no-sandbox"]).status).toBe(0);
  });
});
