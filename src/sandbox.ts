import * as fs from "node:fs";
import * as path from "node:path";
import { Effect, Option } from "effect";
import { isUnder, message, PlantError, resolved } from "./files.ts";
import { systemCallFilter } from "./filter.ts";
import { cutOff } from "./outside.ts";
import { createTemporaryFolder, removeTemporaryFolder } from "./temporary.ts";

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
  // The system calls that a run may make, for the program that starts the sandbox to read from the file handle FILTER.
  readonly filter: Option.Option<Uint8Array>;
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

const FILTER = 3;

export const unprotected: Sandbox = {
  overlay: false,
  filter: Option.none(),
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

// A program can connect to a Unix socket on a read-only disk, and Docker, systemd, tmux, an SSH agent and WSL's bridge to
// Windows then do as it asks outside the sandbox. A run therefore gets a /run and /tmp of its own, and overlays cut off
// the rest of the disk. Without overlays it can use no Unix socket at all, and neither can it with the network, because
// sockets with an abstract name, such as X11's, come with that.
const bwrap = (
  program: string,
  network: boolean,
  overlay: boolean,
): Sandbox => ({
  overlay,
  filter: systemCallFilter(overlay && !network),
  command: ({ beside, copy, cwd, root, scratch, snapshot }, command) => {
    const names = resolved("/etc/resolv.conf");
    const temporary = path.dirname(scratch);
    const own = isUnder(temporary, "/tmp") ? ["/tmp"] : ["/tmp", temporary];
    const replaced = ["/run", ...own].some((folder) => isUnder(root, folder));
    const shown = [
      ...(network && isUnder(names, "/run") ? [names] : []),
      ...(replaced ? [root] : []),
    ];
    const cut = (top: string) =>
      overlay ? cutOff(top, temporary, beside("empty")) : [];
    return [
      program,
      "--ro-bind",
      "/",
      "/",
      ...cut("/"),
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--tmpfs",
      "/run",
      ...own.flatMap((folder) => ["--bind", beside("tmp"), folder]),
      ...shown.flatMap((file) => ["--ro-bind-try", file, file]),
      ...(replaced ? cut(root) : []),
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
      "--seccomp",
      String(FILTER),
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
// launchctl can start or switch off a job of the user's, and no rule on launchd itself stops that. launchd refuses the same
// request from a program without Apple's entitlement, and macOS kills a copy of launchctl, so it is enough to deny that one.
// The rules on lsopen, job-creation and appleevent-send are a second lock behind the ones on mach-lookup and launchctl.
// No test fails without job-creation or appleevent-send alone.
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
(deny process-exec (literal "/bin/launchctl"))
(deny job-creation)
(deny lsopen)
(deny appleevent-send)
(deny signal)
(allow signal (target same-sandbox))`;
  return {
    overlay: false,
    filter: Option.none(),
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

// Makes the folders that the sandbox mounts or names.
export const prepare = ({ beside, copy }: Place, overlay: boolean) => {
  for (const name of ["home", "tmp", "empty"]) {
    fs.mkdirSync(beside(name));
  }
  if (overlay) {
    for (const folder of [beside("changes"), beside("work"), copy]) {
      fs.mkdirSync(folder);
    }
  }
};

// Opens what a run gets besides its output, for as long as `start` takes. That is no standard input: it can be the user's
// terminal, and the first run would leave the others nothing to read.
export const withHandles = <A>(
  sandbox: Sandbox,
  { beside }: Place,
  start: (handles: ReadonlyArray<number>) => A,
) =>
  Option.match(sandbox.filter, {
    onNone: () => start([]),
    onSome: (filter) => {
      const file = beside("filter");
      fs.writeFileSync(file, filter);
      const handle = fs.openSync(file, "r");
      try {
        return start([handle]);
      } finally {
        fs.closeSync(handle);
      }
    },
  });

// Writes to the path that it gets, and passes also when that is refused.
const TRY_TO_WRITE = '(: >"$0") 2>/dev/null; exit 0';

// The folder that needs the most overlays, because something is mounted in it and so each folder in it gets one.
const mostCut = (command: ReadonlyArray<string>) => {
  const counts = new Map<string, number>();
  for (const [index, option] of command.entries()) {
    if (option !== "--ro-overlay") continue;
    const folder = path.dirname(command[index + 1] ?? "/");
    counts.set(folder, (counts.get(folder) ?? 0) + 1);
  }
  const [most] = [...counts].sort(([, a], [, b]) => b - a);
  return most === undefined
    ? ""
    : `. ${most[0]} holds a mount and ${String(most[1])} folders that each need an overlay, more than any other folder.`;
};

// Why the sandbox can't be used here, or none when it runs a program and keeps it from writing outside.
const refusal = Effect.fnUntraced(function* (sandbox: Sandbox) {
  const scratchFolder = yield* Effect.acquireRelease(
    createTemporaryFolder("plant-sandbox-"),
    (folder) => removeTemporaryFolder(folder).pipe(Effect.ignore),
  );
  const scratch = scratchFolder.path;
  const outside = `${scratch}-outside`;
  return yield* Effect.try({
    try: () => {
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
      const command = sandbox.command(place, [
        "/bin/sh",
        "-c",
        TRY_TO_WRITE,
        outside,
      ]);
      const done = withHandles(sandbox, place, (handles) =>
        Bun.spawnSync([...command], {
          stdio: ["ignore", "ignore", "pipe", ...handles],
        }),
      );
      if (done.exitCode !== 0) {
        const said = done.stderr?.toString().trim() ?? "";
        const crowded = said.includes("maximum number of arguments")
          ? mostCut(command)
          : "";
        return Option.some(`The sandbox doesn't start here: ${said}${crowded}`);
      }
      return fs.existsSync(outside)
        ? Option.some(
            "The sandbox starts here but doesn't hold: a program in it could write a file outside its folder.",
          )
        : Option.none();
    },
    catch: (error) => new PlantError({ message: message(error) }),
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        fs.rmSync(outside, { force: true });
      }),
    ),
  );
}, Effect.scoped);

const candidates = Effect.fnUntraced(function* (
  network: boolean,
): Effect.fn.Return<ReadonlyArray<Sandbox>, PlantError> {
  if (process.platform === "darwin") {
    return [seatbelt(network)];
  }
  if (process.platform !== "linux") {
    return yield* new PlantError({
      message: `The tool knows no sandbox for this system. ${WITHOUT}`,
    });
  }
  const program = yield* Effect.sync(() => Bun.which("bwrap"));
  if (program === null) {
    return yield* new PlantError({
      message: `Each run needs the sandbox of bwrap, which isn't on your PATH. Install the package bubblewrap. ${WITHOUT}`,
    });
  }
  // Mounting an overlay needs bwrap 0.11 and a kernel that allows it.
  return [bwrap(program, network, true), bwrap(program, network, false)];
});

// The sandbox of this system, once it has run a program here, and why an earlier candidate, which copies nothing, can't.
export const openSandbox = Effect.fnUntraced(function* (network: boolean) {
  let reason = "";
  for (const sandbox of yield* candidates(network)) {
    const refused = yield* refusal(sandbox);
    if (Option.isNone(refused)) return { sandbox, reason };
    reason = refused.value;
  }
  return yield* new PlantError({ message: `${reason}\n${WITHOUT}` });
});
