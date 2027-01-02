import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { deleteFolder, isUnder, resolved } from "../src/files.ts";
import { cutOff } from "../src/outside.ts";
import { splitLines } from "../src/stdio.ts";

const SCRIPT = path.resolve(import.meta.dirname, "../src/plant.ts");
const { platform } = process;
const linux = platform === "linux" ? test : test.skip;
const macos = platform === "darwin" ? test : test.skip;
// bwrap can lay an overlay since 0.11.
const bwrapVersion =
  platform === "linux"
    ? Bun.spawnSync(["bwrap", "--version"]).stdout.toString()
    : "";
const overlays = Bun.semver.satisfies(
  /[\d.]+/.exec(bwrapVersion)?.[0] ?? "0.0.0",
  ">=0.11.0",
);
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
  deleteFolder(base);
});

// Writes a test whose body is this code, with a check of the value after it.
const writeTest = (body: string) => {
  fs.writeFileSync(
    path.join(root, "value.test.ts"),
    'import { expect, test } from "bun:test";\nimport * as fs from "node:fs";\nimport { value } from "./value.ts";\n' +
      `test("holds", async () => {\n${body}\n  expect(value).toBe(1);\n});\n`,
  );
};

// The place for a socket in ROOT. The copies leave .git out, and a special file elsewhere in ROOT stops the tool.
const gitSocket = () => {
  fs.mkdirSync(path.join(root, ".git"));
  return path.join(root, ".git/socket");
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
  // A command to start the tool with.
  within: ReadonlyArray<string> = [],
) => {
  writeTest(body);
  const done = Bun.spawnSync([...within, ...command(options)], {
    cwd: root,
    env: { ...process.env, ...env },
    stdin: Buffer.from("typed by the user"),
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

  // Only Linux ends a run when nothing is left of the tool to do it.
  for (const [signal, on] of [
    ["SIGINT", sandboxed],
    ["SIGKILL", linux],
  ] as const) {
    on(
      `it ends with all that it started when ${signal} stops the tool`,
      async () => {
        // A number of seconds that no other process here sleeps for.
        const seconds = `6${String(process.pid)}.5`;
        const sleeping = () =>
          Bun.spawnSync(["pgrep", "-f", `^sleep ${seconds}`]).exitCode === 0;
        writeTest(
          `  Bun.spawn(["sleep", "${seconds}"], { detached: ${String(platform === "linux")} });\n  await Bun.sleep(100_000);`,
        );
        // Without a longer limit, `bun test` ends the run by itself after five seconds.
        const patient = [...command([]), "--", "--timeout=600000"];
        const tool = Bun.spawn(patient, {
          cwd: root,
          env: { ...process.env, TMPDIR: base },
          stdout: "ignore",
          stderr: "ignore",
        });
        while (!sleeping()) await Bun.sleep(50);
        tool.kill(signal);
        await tool.exited;
        expect(tool.signalCode ?? tool.exitCode).toBe(
          signal === "SIGINT" ? 130 : signal,
        );
        while (sleeping()) await Bun.sleep(50);
      },
    );
  }

  test("it reads nothing from the terminal or file that the tool was started with", () => {
    const run = plant(
      '  expect(fs.readFileSync(0, "utf8")).toBe("");',
      platform === "win32" ? ["--no-sandbox"] : [],
    );
    expect([run.status, run.lines], run.error).toEqual(CAUGHT);
  });

  // Whether a test can connect to a Unix socket, and whether a named pipe has a reader.
  const REACH = `
  const connects = (unix) => Bun.connect({ unix, socket: { data() {} } }).then((s) => { s.end(); return true; }, () => false);
  const hasReader = (pipe) => { try { fs.closeSync(fs.openSync(pipe, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK)); return true; } catch { return false; } };`;

  linux(
    "it reaches no socket or named pipe of another program, wherever it is",
    () => {
      const folder = path.join(outside, `sandbox-probe-${String(process.pid)}`);
      const temporary = path.join(folder, "temporary");
      fs.mkdirSync(path.join(folder, "deep"), { recursive: true });
      fs.mkdirSync(temporary);
      // The second one is beside the temporary folder of the last run, where no overlay can lie.
      const sockets = [
        path.join(folder, "deep/socket"),
        path.join(folder, "socket"),
        path.join(temporary, "socket"),
        gitSocket(),
        `\0sandbox-probe-${String(process.pid)}`,
      ];
      const pipes = [path.join(folder, "deep/pipe"), path.join(folder, "pipe")];
      const servers = sockets.map((unix) =>
        Bun.listen({ unix, socket: { data() {} } }),
      );
      expect(Bun.spawnSync(["mkfifo", ...pipes]).exitCode).toBe(0);
      const readers = pipes.map((pipe) => fs.openSync(pipe, "r+"));
      try {
        const body = (reached: boolean) => `${REACH}
  for (const socket of ${JSON.stringify(sockets)}) expect([socket, await connects(socket)]).toEqual([socket, ${String(reached)}]);
  for (const pipe of ${JSON.stringify(overlays || reached ? pipes : [])}) expect([pipe, hasReader(pipe)]).toEqual([pipe, ${String(reached)}]);`;
        const open = plant(body(true), ["--no-sandbox"]);
        expect([open.status, open.lines], open.error).toEqual(CAUGHT);
        for (const [options, env] of [
          [[], {}],
          [["--network"], {}],
          [[], { TMPDIR: temporary }],
        ] as const) {
          const run = plant(body(false), options, env);
          expect([run.status, run.lines], run.error).toEqual(CAUGHT);
        }
      } finally {
        for (const server of servers) server.stop(true);
        for (const reader of readers) fs.closeSync(reader);
        deleteFolder(folder);
      }
    },
  );

  // Starts a command where `disk` is mounted on `at`. It mounts as root of a namespace, and then goes on as the user, because
  // root can list any folder. Ubuntu lets no bwrap start another one, so this uses unshare.
  const withMount = (disk: string, at: string) => [
    "unshare",
    "--user",
    "--map-root-user",
    "--mount",
    "sh",
    "-c",
    'mount --bind "$1" "$2" && shift 2 && exec "$@"',
    "sh",
    disk,
    at,
    "unshare",
    "--user",
    `--map-user=${String(process.getuid?.())}`,
    `--map-group=${String(process.getgid?.())}`,
  ];
  // Some systems let no program do that. The next test then checks the same with a made-up list of mounts.
  const canMount =
    platform === "linux" &&
    Bun.spawnSync([
      ...withMount(import.meta.dirname, import.meta.dirname),
      "bwrap",
      "--ro-bind",
      "/",
      "/",
      "--unshare-all",
      "true",
    ]).exitCode === 0;

  test.skipIf(!canMount)(
    "it reaches no socket in a home folder that is a mount under a folder that can't be listed",
    () => {
      const folder = path.join(outside, `sandbox-probe-${String(process.pid)}`);
      const disk = path.join(folder, "disk");
      const homes = path.join(folder, "homes");
      // The kernel writes the space in its list of mounts as \040.
      const home = path.join(homes, "my home");
      fs.mkdirSync(disk, { recursive: true });
      fs.mkdirSync(home, { recursive: true });
      const server = Bun.listen({
        unix: path.join(disk, "socket"),
        socket: { data() {} },
      });
      fs.chmodSync(homes, 0o311);
      try {
        for (const [reached, options] of [
          [true, ["--no-sandbox"]],
          [false, []],
        ] as const) {
          const run = plant(
            `${REACH}\n  expect(await connects(${JSON.stringify(path.join(home, "socket"))})).toBe(${String(reached)});`,
            options,
            {},
            withMount(disk, home),
          );
          expect([run.status, run.lines], run.error).toEqual(CAUGHT);
        }
      } finally {
        server.stop(true);
        fs.chmodSync(homes, 0o700);
        deleteFolder(folder);
      }
    },
  );

  // The probe needs a mount in a tree that cutOff visits.
  const skippedTree = [
    "/dev",
    "/proc",
    "/run",
    "/sys",
    "/tmp",
    "/usr",
    resolved(os.tmpdir()),
  ].some((tree) => isUnder(outside, tree));
  test.skipIf(!overlays || !canMount || skippedTree)(
    "it says why each run gets a full copy when a folder with a mount holds too many folders",
    () => {
      const folder = path.join(outside, `sandbox-probe-${String(process.pid)}`);
      const mount = path.join(folder, "mount");
      fs.mkdirSync(mount, { recursive: true });
      try {
        const calm = plant("", [], {}, withMount(root, mount));
        expect([calm.status, calm.lines], calm.error).toEqual(CAUGHT);
        expect(calm.error).not.toContain("full copy");
        for (let each = 0; each < 1800; each++) {
          fs.mkdirSync(path.join(folder, String(each)));
        }
        const crowded = plant("", [], {}, withMount(root, mount));
        expect([crowded.status, crowded.lines], crowded.error).toEqual(CAUGHT);
        expect(crowded.error).toContain(`Each run gets a full copy of ${root}`);
        expect(crowded.error).toContain("maximum number of arguments");
        expect(crowded.error).toContain(
          // The folder with the mount gets one too.
          `${folder} has 1801 folders`,
        );
      } finally {
        deleteFolder(folder);
      }
    },
  );

  linux(
    "it cuts off each folder that it can, whatever is mounted where",
    () => {
      const at = (name: string) => path.join(base, "machine", name);
      for (const name of [
        "auto/me",
        "auto/idle",
        "boot/efi",
        "homes/me",
        "homes/disk",
        "srv",
      ]) {
        fs.mkdirSync(at(name), { recursive: true });
      }
      fs.chmodSync(at("homes"), 0o311);
      const kinds = new Map([
        [at("auto"), "autofs"],
        [at("auto/me"), "nfs4"],
        [at("boot"), "vfat"],
        [at("homes/disk"), "ext4"],
        [at("hidden"), "ext4"], // a mount that a later one hides
      ]);
      const options = cutOff(at(""), "/tmp", "/empty", kinds, at("homes/me"));
      fs.chmodSync(at("homes"), 0o700);
      expect(
        options
          .filter((_, index) => options[index - 1] === "--ro-overlay")
          .sort(),
      ).toEqual([at("auto/me"), at("homes/disk"), at("homes/me"), at("srv")]);
    },
  );

  linux(
    "it can use a Unix socket of its own where bwrap can lay overlays",
    () => {
      const run = plant(`${REACH}
  let mine = true;
  try { Bun.listen({ unix: "mine", socket: { data() {} } }); } catch { mine = false; }
  expect(mine && await connects("mine")).toBe(${String(overlays)});`);
      expect([run.status, run.lines], run.error).toEqual(CAUGHT);
    },
  );

  linux(
    "it can open no socket to the host of a virtual machine, and use no key of the kernel's",
    () => {
      const body = (own: boolean) => `
  const { dlopen, ptr, read } = await import("bun:ffi");
  const { symbols } = dlopen("libc.so.6", {
    socket: { args: ["i32", "i32", "i32"], returns: "i32" },
    socketpair: { args: ["i32", "i32", "i32", "ptr"], returns: "i32" },
    syscall: { args: ["i64", "i64", "i64", "i64"], returns: "i64" },
    __errno_location: { args: [], returns: "ptr" },
  });
  const errorOf = (result) => Number(result) === -1 ? read.i32(symbols.__errno_location(), 0) : 0;
  const [AF_INET, AF_INET6, AF_NETLINK, AF_VSOCK, SOCK_RAW] = [2, 10, 16, 40, 3];
  const [EAFNOSUPPORT, ENOSYS] = [97, 38];
  for (const family of [AF_INET, AF_INET6]) expect(symbols.socket(family, 1, 0)).toBeGreaterThan(0);
  expect(symbols.socket(AF_NETLINK, SOCK_RAW, 0)).toBeGreaterThan(0);
  expect(errorOf(symbols.socket(AF_VSOCK, 1, 0))).toBe(EAFNOSUPPORT);
  const [add_key, request_key, keyctl] = process.arch === "x64" ? [248, 249, 250] : [217, 218, 219];
  const io_uring_setup = 425;
  for (const call of [add_key, request_key, keyctl, io_uring_setup])
    expect([call, errorOf(symbols.syscall(call, 0, 0, 0))]).toEqual([call, ENOSYS]);
  // Datagram sockets can send to any name, so a run has none where Unix sockets are closed to it.
  const [AF_UNIX, SOCK_STREAM, SOCK_DGRAM] = [1, 1, 2];
  const pair = ptr(new Int32Array(2));
  expect(errorOf(symbols.socket(AF_UNIX, SOCK_STREAM, 0))).toBe(${String(own)} ? 0 : EAFNOSUPPORT);
  const [CLOEXEC, SOCK_SEQPACKET] = [0o2000000, 5];
  for (const type of [SOCK_STREAM, SOCK_SEQPACKET])
    expect(symbols.socketpair(AF_UNIX, type | CLOEXEC, 0, pair)).toBe(0);
  // Linux makes a datagram pair for SOCK_RAW.
  for (const type of [SOCK_DGRAM, SOCK_RAW])
    expect([type, errorOf(symbols.socketpair(AF_UNIX, type | CLOEXEC, 0, pair))]).toEqual([type, ${String(own)} ? 0 : EAFNOSUPPORT]);`;
      for (const [own, options] of [
        [overlays, []],
        [false, ["--network"]],
      ] as const) {
        const run = plant(body(own), options);
        expect([run.status, run.lines], run.error).toEqual(CAUGHT);
      }
    },
  );

  macos("it can't start a job of launchd's", async () => {
    const label = "planted-errors.sandbox-test";
    const mark = path.join(base, "ran");
    const file = path.join(base, "job.plist");
    fs.writeFileSync(
      file,
      `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Label</key><string>${label}</string>` +
        `<key>ProgramArguments</key><array><string>/usr/bin/touch</string><string>${mark}</string></array></dict></plist>`,
    );
    const launchctl = (...args: ReadonlyArray<string>) =>
      Bun.spawnSync(["/bin/launchctl", ...args]).exitCode;
    const user = String(process.getuid?.());
    const domain = [`gui/${user}`, `user/${user}`].find(
      (name) => launchctl("bootstrap", name, file) === 0,
    );
    expect(domain).toBeDefined();
    const job = `${domain ?? ""}/${label}`;
    try {
      const run = plant(
        `  try { Bun.spawnSync(["/bin/launchctl", "kickstart", "${job}"]); } catch {}`,
      );
      expect([run.status, run.lines], run.error).toEqual(CAUGHT);
      await Bun.sleep(1000);
      expect(fs.existsSync(mark)).toBe(false);
      // Outside the sandbox, the same command starts it.
      expect(launchctl("kickstart", job)).toBe(0);
      while (!fs.existsSync(mark)) await Bun.sleep(50);
    } finally {
      launchctl("bootout", job);
    }
  });

  macos("it can't start an app", async () => {
    const mark = path.join(base, "ran");
    const app = path.join(base, "Probe.app");
    fs.mkdirSync(path.join(app, "Contents/MacOS"), { recursive: true });
    fs.writeFileSync(
      path.join(app, "Contents/Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>planted-errors.probe-${String(process.pid)}</string>` +
        "<key>CFBundleExecutable</key><string>probe</string><key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/></dict></plist>",
    );
    fs.writeFileSync(
      path.join(app, "Contents/MacOS/probe"),
      `#!/bin/sh\n/usr/bin/touch '${mark}'\n`,
      { mode: 0o755 },
    );
    const run = plant(
      `  Bun.spawnSync(["/usr/bin/open", "-g", ${JSON.stringify(app)}]);`,
    );
    expect([run.status, run.lines], run.error).toEqual(CAUGHT);
    await Bun.sleep(1000);
    expect(fs.existsSync(mark)).toBe(false);
    // Outside the sandbox, the same command starts it.
    Bun.spawnSync(["/usr/bin/open", "-g", app]);
    while (!fs.existsSync(mark)) await Bun.sleep(50);
  });

  macos("it can't change a setting of the user's", () => {
    const domain = `planted-errors.sandbox-test-${String(process.pid)}`;
    const defaults = (action: string) =>
      Bun.spawnSync(["/usr/bin/defaults", action, domain]).exitCode;
    try {
      const run = plant(
        `  Bun.spawnSync(["/usr/bin/defaults", "write", "${domain}", "changed", "yes"]);`,
      );
      expect([run.status, run.lines], run.error).toEqual(CAUGHT);
      expect(defaults("read")).not.toBe(0);
    } finally {
      defaults("delete");
      // That leaves an empty file when there was a setting.
      fs.rmSync(
        path.join(os.homedir(), `Library/Preferences/${domain}.plist`),
        { force: true },
      );
    }
  });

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

// Makes a folder for PATH with the programs that the tool starts, except bwrap.
const path_ = () => {
  const bin = path.join(base, "bin");
  fs.mkdirSync(bin);
  fs.symlinkSync(Bun.which("cp") ?? "", path.join(bin, "cp"));
  return bin;
};

// Makes such a folder with a bwrap that knows no overlay, as before 0.11.
const withoutOverlay = () => {
  const PATH = path_();
  fs.writeFileSync(
    path.join(PATH, "bwrap"),
    `#!/bin/sh\nfor a in "$@"; do [ "$a" = --overlay ] && exit 1; done\nexec ${Bun.which("bwrap") ?? "bwrap"} "$@"\n`,
    { mode: 0o755 },
  );
  return PATH;
};

describe("the packages in a copy", () => {
  const PACKAGES = [
    "node_modules/dep/index.js",
    "node_modules/.bun/deep@1.0.0/node_modules/deep/index.js",
    "node_modules/.pnpm/deep@1.0.0/node_modules/deep/index.js",
  ];
  const CACHES = [
    "node_modules/.tsbuildinfo",
    "node_modules/.cache/state",
    "node_modules/dep/node_modules/.vite/state",
  ];

  // Runs a test that changes each of those files in its copy. Before that, it fails unless the original of a package file
  // has this number of names. A linked copy is the second one.
  const change = (
    names: 1 | 2,
    options: ReadonlyArray<string> = [],
    env: Readonly<Record<string, string>> = {},
  ) => {
    const files = [...PACKAGES, ...CACHES];
    for (const file of files) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), "original", { mode: 0o644 });
    }
    fs.writeFileSync(
      path.join(base, "plants.json"),
      JSON.stringify([
        ["another value", "value = 1", "value = 2"],
        ["another package", "original", "planted", PACKAGES[0]],
      ]),
    );
    const run = plant(
      `  const names = (file: string) => fs.statSync(${JSON.stringify(root)} + "/" + file).nlink;
  expect(${JSON.stringify(PACKAGES)}.map(names)).toEqual([${names}, ${names}, ${names}]);
  expect(["value.ts", ...${JSON.stringify(CACHES)}].map(names)).toEqual([1, 1, 1, 1]);
  for (const file of ${JSON.stringify(files)}) {
    expect(fs.readFileSync(file, "utf8")).toBe("original");
    fs.appendFileSync(file, " changed");
    fs.chmodSync(file, 0o600);
  }
  fs.rmSync("node_modules/dep", { recursive: true });`,
      options,
      env,
    );
    expect([run.status, run.lines], run.error).toEqual([
      0,
      [
        "CAUGHT another value: holds [AssertionError] failed",
        "CAUGHT another package: holds [AssertionError] failed",
        "2 of 2 plants caught",
      ],
    ]);
    for (const file of files) {
      const original = path.join(root, file);
      expect(fs.readFileSync(original, "utf8")).toBe("original");
      expect(fs.statSync(original).mode & 0o777).toBe(0o644);
      expect(fs.statSync(original).nlink).toBe(1);
    }
  };

  (overlays ? linux : test.skip)(
    "are links where an overlay protects them, and caches are not",
    () => {
      change(2);
    },
  );

  (overlays ? linux : test.skip)(
    "are full copies on another disk than the originals",
    () => {
      // A folder in memory, so on a disk of its own.
      const TMPDIR = fs.mkdtempSync("/dev/shm/plant-box-");
      try {
        change(1, [], { TMPDIR });
      } finally {
        deleteFolder(TMPDIR);
      }
    },
  );

  linux("are full copies without an overlay", () => {
    change(1, [], { PATH: withoutOverlay() });
  });

  linux("are full copies without a sandbox", () => {
    change(1, ["--no-sandbox"]);
  });
});

describe("without a sandbox to run in", () => {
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

  linux("a bwrap that starts but protects nothing stops the tool", () => {
    const PATH = path_();
    fs.writeFileSync(
      path.join(PATH, "bwrap"),
      '#!/bin/sh\nwhile [ "$1" != /bin/sh ]; do shift; done\nexec "$@"\n',
      { mode: 0o755 },
    );
    const run = plant('  fs.writeFileSync("made", "");', [], {
      PATH,
      TMPDIR: base,
    });
    expect([run.status, run.lines]).toEqual([2, []]);
    expect(run.error).toContain("starts here but doesn't hold");
    // Neither the trial's file nor a copy is left.
    expect(fs.readdirSync(base).sort()).toEqual([
      "bin",
      "plants.json",
      "project",
    ]);
  });

  (overlays ? linux : test.skip)(
    "a run starts again when a folder that bwrap covers goes away",
    () => {
      const PATH = path_();
      // The first call tries the sandbox, and the third plants the error.
      fs.writeFileSync(
        path.join(PATH, "bwrap"),
        `#!/bin/sh
echo >>"${base}/calls"
if [ "$(/usr/bin/wc -l <"${base}/calls")" = 3 ]; then
  echo "bwrap: Can't find source path /home/me/a.lock: No such file or directory"
  exit 1
fi
exec ${Bun.which("bwrap") ?? "bwrap"} "$@"
`,
        { mode: 0o755 },
      );
      const run = plant("", [], { PATH });
      expect([run.status, run.lines], run.error).toEqual(CAUGHT);
    },
  );

  linux("a bwrap that can't mount an overlay runs on full copies", () => {
    const PATH = withoutOverlay();
    const socket = gitSocket();
    using _ = Bun.listen({ unix: socket, socket: { data() {} } });
    // Without overlays, no Unix socket is open to it, so it can't reach this one.
    const run = plant(
      `  fs.writeFileSync("made", "");
  await expect(Bun.connect({ unix: ${JSON.stringify(socket)}, socket: { data() {} } })).rejects.toThrow();`,
      [],
      { PATH },
    );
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
