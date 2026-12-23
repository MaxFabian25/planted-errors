import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Option } from "effect";
import {
  deleteFolder,
  isUnder,
  message,
  PlantError,
  resolved,
} from "./files.ts";

// The folders of one run. Everything that the run may write is under `scratch`.
export interface Place {
  readonly scratch: string;
  readonly snapshot: string;
  readonly root: string;
  readonly copy: string;
  readonly cwd: string;
  // A path in `scratch` that no copy can have.
  readonly beside: (name: string) => string;
}

export interface Sandbox {
  // Whether it mounts the snapshot as the copy, so that nothing has to be copied. Changes then go to `changes`.
  readonly overlay: boolean;
  readonly command: (
    place: Place,
    command: ReadonlyArray<string>,
  ) => ReadonlyArray<string>;
  // The variables that lead a program to the user's own folders, pointed at the run's.
  readonly variables: (
    place: Place,
    environment: Readonly<Record<string, string | undefined>>,
  ) => Record<string, string | undefined>;
  // The run's CPU seconds, where the sandbox has to count them itself.
  readonly cpuSeconds: (place: Place) => Option.Option<number>;
}

export const unprotected: Sandbox = {
  overlay: false,
  command: (_, command) => command,
  variables: (_, environment) => ({ ...environment }),
  cpuSeconds: () => Option.none(),
};

const ownFolders =
  (temporary: (place: Place) => string): Sandbox["variables"] =>
  (place, environment) => {
    const tmp = temporary(place);
    return {
      ...Object.fromEntries(
        Object.entries(environment).filter(
          ([name]) => !name.startsWith("XDG_"),
        ),
      ),
      HOME: place.beside("home"),
      TMPDIR: tmp,
      TMP: tmp,
      TEMP: tmp,
    };
  };

// The shell writes the CPU time of what it ran, because bwrap ends before the system adds it up.
const TIMED = '"$@"; status=$?; times >"$0"; exit $status';
const seconds = (text: string) =>
  [...text.matchAll(/(\d+)m([\d.,]+)s/g)].reduce(
    (sum, [, minutes, rest = ""]) =>
      sum + Number(minutes) * 60 + Number(rest.replace(",", ".")),
    0,
  );

// A program can connect to a Unix socket on a read-only disk, and Docker, systemd, tmux and WSL's bridge to Windows then
// do as it asks outside the sandbox. Their sockets are in /run and /tmp, so a run gets its own.
const bwrap = (
  program: string,
  network: boolean,
  overlay: boolean,
): Sandbox => ({
  overlay,
  command: ({ beside, copy, cwd, root, scratch, snapshot }, command) => {
    const names = resolved("/etc/resolv.conf");
    const shown = [
      ...(network && isUnder(names, "/run") ? [names] : []),
      ...(isUnder(root, "/tmp") || isUnder(root, "/run") ? [root] : []),
    ];
    return [
      program,
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--tmpfs",
      "/run",
      "--bind",
      beside("tmp"),
      "/tmp",
      ...shown.flatMap((file) => ["--ro-bind-try", file, file]),
      "--bind",
      scratch,
      scratch,
      ...(overlay
        ? [
            "--overlay-src",
            snapshot,
            "--overlay",
            beside("changes"),
            beside("work"),
            copy,
          ]
        : []),
      "--unshare-all",
      ...(network ? ["--share-net"] : []),
      "--die-with-parent",
      "--chdir",
      cwd,
      "/bin/sh",
      "-c",
      TIMED,
      beside("times"),
      ...command,
    ];
  },
  variables: ownFolders(() => "/tmp"),
  cpuSeconds: ({ beside }) => {
    try {
      // The second line is about the programs that the shell ran.
      const [, ran] = fs.readFileSync(beside("times"), "utf8").split("\n");
      return Option.map(Option.fromUndefinedOr(ran), seconds);
    } catch {
      return Option.none(); // the run was stopped
    }
  },
});

// macOS gives a run no network of its own, so even localhost is the user's and stays closed.
const seatbelt = (network: boolean): Sandbox => {
  const profile = `(version 1)
(allow default)
(deny file-write*)
(allow file-write* (subpath (param "SCRATCH")) (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/ptmx") (literal "/dev/dtracehelper"))
(deny ${network ? "network-outbound (remote unix-socket)" : "network*"})
(allow network* (subpath (param "SCRATCH")))
${network ? '(allow network-outbound (literal "/private/var/run/mDNSResponder"))' : ""}
(deny mach-lookup)
(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.system.logger") (global-name "com.apple.logd") (global-name "com.apple.system.notification_center") (global-name "com.apple.bsd.dirhelper")${network ? ' (global-name "com.apple.SystemConfiguration.configd") (global-name "com.apple.trustd.agent")' : ""})
(deny job-creation)
(deny lsopen)
(deny appleevent-send)
(deny signal)
(allow signal (target same-sandbox))`;
  return {
    overlay: false,
    command: ({ scratch }, command) => [
      SEATBELT,
      "-D",
      `SCRATCH=${scratch}`,
      "-p",
      profile,
      ...command,
    ],
    variables: ownFolders(({ beside }) => beside("tmp")),
    cpuSeconds: () => Option.none(),
  };
};
const SEATBELT = "/usr/bin/sandbox-exec";

export const NO_SANDBOX = "--no-sandbox";
const WITHOUT = `Pass ${NO_SANDBOX} to run without one. A planted error can then change your files and reach your other programs.`;

export const temporaryFolder = (name: string) =>
  fs.mkdtempSync(path.join(resolved(os.tmpdir()), name));

// Makes the folders that the sandbox mounts or names.
export const prepare = ({ beside, copy }: Place, overlay: boolean) => {
  for (const name of ["home", "tmp"]) {
    fs.mkdirSync(beside(name));
  }
  if (overlay) {
    for (const folder of [beside("changes"), beside("work"), copy]) {
      fs.mkdirSync(folder);
    }
  }
};

// Why the sandbox can't run a program here, or none when it can.
const refusal = (sandbox: Sandbox) => {
  const scratch = temporaryFolder("plant-sandbox-");
  try {
    const copy = path.join(scratch, "copy");
    const snapshot = path.join(scratch, "snapshot");
    fs.mkdirSync(snapshot);
    const place: Place = {
      scratch,
      snapshot,
      root: snapshot,
      copy,
      cwd: scratch,
      beside: (name) => path.join(scratch, `copy.${name}`),
    };
    prepare(place, sandbox.overlay);
    const done = Bun.spawnSync([...sandbox.command(place, ["true"])], {
      stdout: "ignore",
      stderr: "pipe",
    });
    return done.exitCode === 0
      ? Option.none()
      : Option.some(done.stderr.toString().trim());
  } finally {
    deleteFolder(scratch);
  }
};

const candidates = (network: boolean): ReadonlyArray<Sandbox> => {
  if (process.platform === "darwin") {
    return [seatbelt(network)];
  }
  if (process.platform !== "linux") {
    throw new Error(`The tool knows no sandbox for this system. ${WITHOUT}`);
  }
  const program = Bun.which("bwrap");
  if (program === null) {
    throw new Error(
      `Each run needs the sandbox of bwrap, which isn't on your PATH. Install the package bubblewrap. ${WITHOUT}`,
    );
  }
  // Mounting an overlay needs bwrap 0.11 and a kernel that allows it.
  return [bwrap(program, network, true), bwrap(program, network, false)];
};

// The sandbox of this system, once it has run a program here.
export const openSandbox = (network: boolean) =>
  Effect.try({
    try: () => {
      let reason = "";
      for (const sandbox of candidates(network)) {
        const refused = refusal(sandbox);
        if (Option.isNone(refused)) return sandbox;
        reason = refused.value;
      }
      throw new Error(`The sandbox doesn't start here: ${reason}\n${WITHOUT}`);
    },
    catch: (error) => new PlantError({ message: message(error) }),
  });
