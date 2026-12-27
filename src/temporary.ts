import { dlopen, FFIType, ptr } from "bun:ffi";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Option } from "effect";
import {
  deleteFolder,
  makeWritable,
  message,
  PlantError,
  resolved,
} from "./files.ts";

export const LOCK_NAME = ".planted-errors-lock";

// What the mark of a folder holds. The path and the folder's number on the disk tell the folder that the tool made from
// one that somebody copied, moved or restored together with its mark.
export const markOf = (folder: string) =>
  Buffer.from(
    `planted-errors-lock-v1\n${String(fs.lstatSync(folder, { bigint: true }).ino)}\n${folder}\n`,
    "utf8",
  );

const PREFIX = "plant-";
const LOCK_EX_NB = 2 | 4; // LOCK_EX | LOCK_NB on both Linux and macOS

const GENERIC_READ_WRITE = 0xc0000000; // GENERIC_READ | GENERIC_WRITE
const CREATE_NEW = 1;
const OPEN_EXISTING = 3;
const FILE_ATTRIBUTE_NORMAL = 0x80;
const FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
const INVALID_HANDLE = -1n;

const UNIX_LIBRARIES: Partial<Record<NodeJS.Platform, ReadonlyArray<string>>> =
  {
    darwin: ["/usr/lib/libSystem.B.dylib"],
    linux: ["libc.so.6", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1"],
  };

export type TemporaryPrefix = "plant-" | "plant-snapshot-" | "plant-sandbox-";

export interface ManagedFolder {
  readonly path: string;
  readonly close: () => void;
}

export interface CleanupFailure {
  readonly folder: string;
  readonly reason: string;
  readonly used?: boolean;
}

export interface CleanupResult {
  readonly removed: number;
  // The leftover folders that this start uses. They have no mark any more, so no start deletes them.
  readonly kept: ReadonlyArray<string>;
  readonly failures: ReadonlyArray<CleanupFailure>;
}

type UnixFlock = (fd: number, operation: number) => number;

interface Win32LockApi {
  readonly CreateFileW: (
    fileName: number,
    desiredAccess: number,
    shareMode: number,
    securityAttributes: null,
    creationDisposition: number,
    flagsAndAttributes: number,
    templateFile: null,
  ) => bigint;
  readonly WriteFile: (
    handle: bigint,
    buffer: number,
    bytesToWrite: number,
    bytesWritten: number,
    overlapped: null,
  ) => number;
  readonly ReadFile: (
    handle: bigint,
    buffer: number,
    bytesToRead: number,
    bytesRead: number,
    overlapped: null,
  ) => number;
  readonly CloseHandle: (handle: bigint) => number;
}

let cachedFlock: Option.Option<UnixFlock> | undefined;
let cachedWin32: Option.Option<Win32LockApi> | undefined;

const toPlantError = (error: unknown) =>
  new PlantError({ message: message(error) });

const unixFlock = Effect.sync((): Option.Option<UnixFlock> => {
  if (cachedFlock !== undefined) return cachedFlock;
  for (const library of UNIX_LIBRARIES[process.platform] ?? []) {
    try {
      const { symbols } = dlopen(library, {
        flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      });
      cachedFlock = Option.some(symbols.flock);
      return cachedFlock;
    } catch {
      // Try the next C library name.
    }
  }
  cachedFlock = Option.none();
  return cachedFlock;
});

const win32Api = Effect.sync((): Option.Option<Win32LockApi> => {
  if (cachedWin32 !== undefined) return cachedWin32;
  if (process.platform !== "win32") {
    cachedWin32 = Option.none();
    return cachedWin32;
  }
  try {
    const { symbols } = dlopen("kernel32.dll", {
      CreateFileW: {
        args: [
          FFIType.ptr,
          FFIType.u32,
          FFIType.u32,
          FFIType.ptr,
          FFIType.u32,
          FFIType.u32,
          FFIType.ptr,
        ],
        returns: FFIType.i64,
      },
      WriteFile: {
        args: [FFIType.i64, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32,
      },
      ReadFile: {
        args: [FFIType.i64, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32,
      },
      CloseHandle: {
        args: [FFIType.i64],
        returns: FFIType.i32,
      },
    });
    cachedWin32 = Option.some(symbols);
    return cachedWin32;
  } catch {
    cachedWin32 = Option.none();
    return cachedWin32;
  }
});

const winPath = (file: string) => {
  const absolute = path.resolve(file);
  if (absolute.startsWith("\\\\?\\")) return absolute;
  if (absolute.startsWith("\\\\")) return `\\\\?\\UNC\\${absolute.slice(2)}`;
  return `\\\\?\\${absolute}`;
};

const defaultBaseDir = Effect.try({
  try: () => resolved(os.tmpdir()),
  catch: toPlantError,
});

const lstatOption = (target: string) =>
  Effect.sync((): Option.Option<fs.Stats> => {
    try {
      return Option.some(fs.lstatSync(target));
    } catch {
      return Option.none();
    }
  });

const holdsMark = (fd: number, mark: Buffer) =>
  Effect.try({
    try: () => {
      const buffer = Buffer.alloc(mark.length + 1);
      let total = 0;
      while (total < buffer.length) {
        const read = fs.readSync(
          fd,
          buffer,
          total,
          buffer.length - total,
          total,
        );
        if (read === 0) break;
        total += read;
      }
      return buffer.subarray(0, total).equals(mark);
    },
    catch: toPlantError,
  });

// Deletes off the main thread, so that a signal is handled meanwhile.
const deleteAsync = (target: string) =>
  Effect.tryPromise({
    // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- `rm` takes no signal. An interruption goes on without it, and the program then exits.
    try: () => fs.promises.rm(target, { recursive: true, force: true }),
    catch: toPlantError,
  });

// Deletes everything inside `folder` except the lock file, so a kill mid-deletion still leaves the folder marked for
// the next start to finish.
const deleteContentsExceptLock = Effect.fnUntraced(function* (folder: string) {
  const entries = yield* Effect.try({
    try: () => {
      if (process.platform !== "win32") {
        try {
          fs.chmodSync(folder, 0o700);
        } catch {
          // Leave permission errors for readdirSync below.
        }
      }
      return fs.readdirSync(folder, { withFileTypes: true });
    },
    catch: toPlantError,
  });
  for (const entry of entries) {
    if (entry.name === LOCK_NAME) continue;
    const child = path.join(folder, entry.name);
    yield* deleteAsync(child).pipe(
      Effect.catchTag("PlantError", () =>
        Effect.try({
          try: () => {
            if (entry.isDirectory()) makeWritable(child);
            else if (entry.isFile()) fs.chmodSync(child, 0o600);
          },
          catch: toPlantError,
        }).pipe(Effect.andThen(deleteAsync(child))),
      ),
    );
  }
});

// Unlinks the mark of `folder` and says whether it was still there.
const unlinkMark = (folder: string) => {
  try {
    fs.unlinkSync(path.join(folder, LOCK_NAME));
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
};

// Deletes a folder that holds nothing any more. When that fails, because a program still writes there, the folder gets
// its mark back, so that a later start tries again.
const deleteEmptied = (folder: string, mark: Buffer) => {
  try {
    if (process.platform === "win32") deleteFolder(folder);
    else fs.rmdirSync(folder);
  } catch (error) {
    try {
      fs.writeFileSync(path.join(folder, LOCK_NAME), mark, {
        flag: "wx",
        mode: 0o600,
      });
    } catch {
      // The first error says what is wrong.
    }
    throw error;
  }
};

// Which folder a path leads to, whatever its spelling, such as another case on macOS or a short name on Windows.
const identity = (folder: string): Option.Option<string> => {
  try {
    const { dev, ino } = fs.statSync(folder, { bigint: true });
    return Option.some(`${String(dev)}:${String(ino)}`);
  } catch {
    return Option.none();
  }
};

const MAX_SYMLINK_HOPS = 40;

// Walks `file` component by component, expanding each symlink one hop at a time, and collects every real folder it
// passes through (including intermediate symlink hops and parents of dangling targets).
const walkPath = (file: string, real: Set<string>) => {
  const start = path.resolve(file);
  let current = path.parse(start).root;
  const parts = start.slice(current.length).split(path.sep).filter(Boolean);
  let hops = 0;
  real.add(current);
  while (parts.length > 0) {
    const part = parts.shift();
    if (part === undefined) break;
    const next = path.join(current, part);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(next);
    } catch {
      break;
    }
    if (stat.isSymbolicLink()) {
      if (hops >= MAX_SYMLINK_HOPS) break;
      hops += 1;
      let linkTarget: string;
      try {
        linkTarget = fs.readlinkSync(next);
      } catch {
        break;
      }
      const target = path.resolve(current, linkTarget);
      current = path.parse(target).root;
      real.add(current);
      parts.unshift(
        ...target.slice(current.length).split(path.sep).filter(Boolean),
      );
      continue;
    }
    current = next;
    real.add(current);
  }
};

// Every folder that one of these paths leads through, also behind a chain of links. `named` has those whose name is
// one of the tool's.
const foldersOn = (files: ReadonlyArray<string>) => {
  const real = new Set<string>();
  for (const file of files) {
    walkPath(file, real);
  }
  return {
    identities: new Set(
      [...real].flatMap((file) => Option.toArray(identity(file))),
    ),
    named: [...real].filter((file) => path.basename(file).startsWith(PREFIX)),
  };
};

const lockUnixFolder = Effect.fnUntraced(function* (
  folder: string,
  flock: UnixFlock,
) {
  const staging = path.join(folder, `${LOCK_NAME}.tmp`);
  const lockPath = path.join(folder, LOCK_NAME);
  const fd = yield* Effect.try({
    try: () =>
      fs.openSync(
        staging,
        fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL,
        0o600,
      ),
    catch: toPlantError,
  });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try {
      fs.closeSync(fd);
    } catch {
      // Already closed.
    }
  };
  return yield* Effect.gen(function* () {
    const locked = yield* Effect.sync(() => flock(fd, LOCK_EX_NB) === 0);
    if (!locked) {
      return yield* new PlantError({ message: `could not lock ${lockPath}` });
    }
    yield* Effect.try({
      try: () => {
        const mark = markOf(folder);
        let offset = 0;
        while (offset < mark.length) {
          offset += fs.writeSync(
            fd,
            mark,
            offset,
            mark.length - offset,
            offset,
          );
        }
        // Publishing by rename ensures cleanup never sees an unlocked mark file.
        fs.renameSync(staging, lockPath);
      },
      catch: toPlantError,
    });
    return close;
  }).pipe(Effect.tapError(() => Effect.sync(close)));
});

const lockWindowsFolder = Effect.fnUntraced(function* (
  folder: string,
  win32: Win32LockApi,
) {
  const lockPath = path.join(folder, LOCK_NAME);
  const mark = yield* Effect.try({
    try: () => markOf(folder),
    catch: toPlantError,
  });
  const handle = yield* Effect.sync(() => {
    const nameBuffer = Buffer.from(`${winPath(lockPath)}\0`, "utf16le");
    return win32.CreateFileW(
      ptr(nameBuffer),
      GENERIC_READ_WRITE,
      0,
      null,
      CREATE_NEW,
      FILE_ATTRIBUTE_NORMAL,
      null,
    );
  });
  if (handle === INVALID_HANDLE || handle === 0n) {
    return yield* new PlantError({
      message: `could not create exclusive lock ${lockPath}`,
    });
  }
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    win32.CloseHandle(handle);
  };
  const ok = yield* Effect.sync(() => {
    const written = new Uint32Array(1);
    const result = win32.WriteFile(
      handle,
      ptr(mark),
      mark.length,
      ptr(written),
      null,
    );
    return result !== 0 && written[0] === mark.length;
  });
  if (!ok) {
    close();
    return yield* new PlantError({
      message: `could not write lock marker ${lockPath}`,
    });
  }
  return close;
});

const createLockedFolder = Effect.fnUntraced(function* (
  parent: string,
  prefix: TemporaryPrefix,
  lock: (folder: string) => Effect.Effect<() => void, PlantError>,
): Effect.fn.Return<ManagedFolder, PlantError> {
  const folder = yield* Effect.try({
    try: () => fs.mkdtempSync(path.join(parent, prefix)),
    catch: toPlantError,
  });
  const close = yield* lock(folder).pipe(
    Effect.tapError(() =>
      Effect.sync(() => {
        try {
          deleteFolder(folder);
        } catch {
          // Best-effort cleanup of an unlocked empty directory.
        }
      }),
    ),
  );
  return { path: folder, close };
});

// Creates a temporary folder in `baseDir` (defaulting to os.tmpdir()) and holds an OS-released exclusive lock on its
// mark file so a later start can prove whether this run is still alive.
export const createTemporaryFolder = Effect.fnUntraced(function* (
  prefix: TemporaryPrefix,
  baseDir?: string,
): Effect.fn.Return<ManagedFolder, PlantError> {
  const parent = baseDir ?? (yield* defaultBaseDir);
  if (process.platform === "win32") {
    const api = yield* win32Api;
    return yield* createLockedFolder(parent, prefix, (folder) =>
      Option.isSome(api)
        ? lockWindowsFolder(folder, api.value)
        : Effect.succeed(() => {}),
    );
  }
  const api = yield* unixFlock;
  return yield* createLockedFolder(parent, prefix, (folder) =>
    Option.isSome(api)
      ? lockUnixFolder(folder, api.value)
      : Effect.succeed(() => {}),
  );
});

// Removes a temporary folder owned by this process and releases its lock.
export const removeTemporaryFolder = Effect.fnUntraced(function* (
  folder: ManagedFolder,
): Effect.fn.Return<void, PlantError> {
  yield* Effect.gen(function* () {
    const exists = yield* Effect.sync(() => fs.existsSync(folder.path));
    if (!exists) return;
    yield* deleteContentsExceptLock(folder.path);
    // Windows can't delete a file that is open.
    if (process.platform === "win32") yield* Effect.sync(folder.close);
    yield* Effect.try({
      try: () => {
        const mark = markOf(folder.path);
        fs.accessSync(path.dirname(folder.path), fs.constants.W_OK);
        unlinkMark(folder.path);
        deleteEmptied(folder.path, mark);
      },
      catch: toPlantError,
    });
  }).pipe(Effect.ensuring(Effect.sync(folder.close)));
});

type CleanOutcome =
  | { readonly kind: "skip" }
  | { readonly kind: "removed" }
  | { readonly kind: "kept" }
  | { readonly kind: "failed"; readonly reason: string };

const SKIP: CleanOutcome = { kind: "skip" };
const REMOVED: CleanOutcome = { kind: "removed" };
const KEPT: CleanOutcome = { kind: "kept" };

const markOption = (folder: string) =>
  Effect.try({ try: () => markOf(folder), catch: toPlantError }).pipe(
    Effect.option,
  );

// Deletes a leftover folder whose lock the caller holds. One that this start uses loses its mark instead, because what
// is in it is somebody's work from now on.
const settle = (
  folder: string,
  mark: Buffer,
  used: boolean,
  beforeUnlink: () => void,
) =>
  (used ? Effect.void : deleteContentsExceptLock(folder)).pipe(
    Effect.andThen(
      Effect.try({
        try: (): CleanOutcome => {
          if (!used) {
            fs.accessSync(path.dirname(folder), fs.constants.W_OK);
          }
          beforeUnlink();
          // A read-only folder that this start uses still has to lose its mark so a later start won't chmod and delete it.
          let restoreMode: number | undefined;
          if (used && process.platform !== "win32") {
            const mode = fs.lstatSync(folder).mode & 0o777;
            if ((mode & 0o200) === 0) {
              fs.chmodSync(folder, mode | 0o200);
              restoreMode = mode;
            }
          }
          try {
            // Without its lock, another start can have been faster.
            if (!unlinkMark(folder)) return SKIP;
          } finally {
            if (restoreMode !== undefined) {
              try {
                fs.chmodSync(folder, restoreMode);
              } catch {
                // Keep any unlink error or outcome.
              }
            }
          }
          if (used) return KEPT;
          deleteEmptied(folder, mark);
          return REMOVED;
        },
        catch: toPlantError,
      }),
    ),
    Effect.catchTag("PlantError", (error) =>
      Effect.succeed<CleanOutcome>({ kind: "failed", reason: error.message }),
    ),
  );

const cleanUnixCandidate = Effect.fnUntraced(function* (
  folderPath: string,
  used: boolean,
  currentUid: number | undefined,
  flock: UnixFlock,
): Effect.fn.Return<CleanOutcome> {
  const maybeDir = yield* lstatOption(folderPath);
  if (Option.isNone(maybeDir)) return SKIP;
  const dirStat = maybeDir.value;
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return SKIP;
  if (currentUid !== undefined && dirStat.uid !== currentUid) return SKIP;

  const lockPath = path.join(folderPath, LOCK_NAME);
  const maybeLock = yield* lstatOption(lockPath);
  if (Option.isNone(maybeLock)) return SKIP;
  const lockStat = maybeLock.value;
  if (!lockStat.isFile() || lockStat.isSymbolicLink()) return SKIP;
  if (currentUid !== undefined && lockStat.uid !== currentUid) return SKIP;

  const maybeFd = yield* Effect.sync((): Option.Option<number> => {
    try {
      return Option.some(
        fs.openSync(
          lockPath,
          fs.constants.O_RDONLY |
            fs.constants.O_NOFOLLOW |
            fs.constants.O_NONBLOCK,
        ),
      );
    } catch {
      return Option.none();
    }
  });
  if (Option.isNone(maybeFd)) return SKIP;
  const fd = maybeFd.value;
  const closeFd = Effect.sync(() => {
    try {
      fs.closeSync(fd);
    } catch {
      // Already closed.
    }
  });
  return yield* Effect.gen(function* () {
    const openedStat = yield* Effect.try({
      try: () => fs.fstatSync(fd),
      catch: toPlantError,
    });
    if (!openedStat.isFile()) return SKIP;
    if (currentUid !== undefined && openedStat.uid !== currentUid) return SKIP;
    const locked = yield* Effect.sync(() => flock(fd, LOCK_EX_NB) === 0);
    if (!locked) return SKIP;
    const mark = yield* markOption(folderPath);
    if (Option.isNone(mark)) return SKIP;
    const matched = yield* holdsMark(fd, mark.value);
    if (!matched) return SKIP;

    // Re-check paths after locking so a concurrent cleanup or swap cannot redirect deletion.
    const currentDir = yield* lstatOption(folderPath);
    const currentLock = yield* lstatOption(lockPath);
    if (
      Option.isNone(currentDir) ||
      Option.isNone(currentLock) ||
      currentDir.value.isSymbolicLink() ||
      currentLock.value.isSymbolicLink() ||
      !currentDir.value.isDirectory() ||
      !currentLock.value.isFile() ||
      currentDir.value.dev !== dirStat.dev ||
      currentDir.value.ino !== dirStat.ino ||
      currentLock.value.dev !== openedStat.dev ||
      currentLock.value.ino !== openedStat.ino
    ) {
      return SKIP;
    }

    return yield* settle(folderPath, mark.value, used, () => {});
  }).pipe(
    Effect.catchTag("PlantError", () => Effect.succeed(SKIP)),
    Effect.ensuring(closeFd),
  );
});

const cleanWindowsCandidate = Effect.fnUntraced(function* (
  folderPath: string,
  used: boolean,
  win32: Win32LockApi,
): Effect.fn.Return<CleanOutcome> {
  const maybeDir = yield* lstatOption(folderPath);
  if (Option.isNone(maybeDir)) return SKIP;
  if (!maybeDir.value.isDirectory() || maybeDir.value.isSymbolicLink()) {
    return SKIP;
  }

  const lockPath = path.join(folderPath, LOCK_NAME);
  const maybeLock = yield* lstatOption(lockPath);
  if (Option.isNone(maybeLock)) return SKIP;
  if (!maybeLock.value.isFile() || maybeLock.value.isSymbolicLink()) {
    return SKIP;
  }

  const handle = yield* Effect.sync(() => {
    const nameBuffer = Buffer.from(`${winPath(lockPath)}\0`, "utf16le");
    return win32.CreateFileW(
      ptr(nameBuffer),
      GENERIC_READ_WRITE,
      0,
      null,
      OPEN_EXISTING,
      FILE_FLAG_OPEN_REPARSE_POINT,
      null,
    );
  });
  if (handle === INVALID_HANDLE || handle === 0n) return SKIP;

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    win32.CloseHandle(handle);
  };
  return yield* Effect.gen(function* () {
    const maybeMark = yield* markOption(folderPath);
    if (Option.isNone(maybeMark)) return SKIP;
    const mark = maybeMark.value;
    const matched = yield* Effect.sync(() => {
      const buffer = Buffer.alloc(mark.length + 1);
      const readCount = new Uint32Array(1);
      const ok = win32.ReadFile(
        handle,
        ptr(buffer),
        buffer.length,
        ptr(readCount),
        null,
      );
      return (
        ok !== 0 &&
        readCount[0] === mark.length &&
        buffer.subarray(0, mark.length).equals(mark)
      );
    });
    if (!matched) return SKIP;

    const currentDir = yield* lstatOption(folderPath);
    if (
      Option.isNone(currentDir) ||
      !currentDir.value.isDirectory() ||
      currentDir.value.isSymbolicLink()
    ) {
      return SKIP;
    }

    // Windows can't delete a file that is open.
    return yield* settle(folderPath, mark, used, close);
  }).pipe(Effect.ensuring(Effect.sync(close)));
});

// Removes marked temporary folders left behind by dead runs in `baseDir`. Folders owned by another user, symlinks,
// folders without a valid mark, and folders whose lock is held by a live run are left alone. One that a path in `used`
// leads through stays too, and loses its mark. That goes for one outside `baseDir` as well, because a start with another
// temporary folder can clean there.
export const cleanTemporaryFolders = Effect.fnUntraced(function* ({
  baseDir,
  currentUid,
  used = [],
}: {
  readonly baseDir?: string;
  readonly currentUid?: number;
  readonly used?: ReadonlyArray<string>;
} = {}): Effect.fn.Return<CleanupResult> {
  const nothing: CleanupResult = { removed: 0, kept: [], failures: [] };
  const resolvedBase =
    baseDir ??
    (yield* defaultBaseDir.pipe(
      Effect.catchTag("PlantError", () => Effect.succeed("")),
    ));
  if (resolvedBase === "") return nothing;

  const uid =
    currentUid ??
    (yield* Effect.sync(() =>
      typeof process.getuid === "function" ? process.getuid() : undefined,
    ));

  const entries = yield* Effect.sync((): ReadonlyArray<fs.Dirent> => {
    try {
      return fs.readdirSync(resolvedBase, { withFileTypes: true });
    } catch {
      return [];
    }
  });

  const { identities, named } = yield* Effect.sync(() => foldersOn(used));
  const candidates = new Set([
    ...entries
      .filter((entry) => entry.name.startsWith(PREFIX) && entry.isDirectory())
      .map((entry) => path.join(resolvedBase, entry.name)),
    ...named,
  ]);
  const windows = process.platform === "win32" ? yield* win32Api : undefined;
  const flock = yield* unixFlock;

  let removed = 0;
  const kept: Array<string> = [];
  const failures: Array<CleanupFailure> = [];
  for (const folder of candidates) {
    const inUse = yield* Effect.sync(() =>
      Option.exists(identity(folder), (id) => identities.has(id)),
    );
    let outcome: CleanOutcome = { kind: "skip" };
    if (windows !== undefined && Option.isSome(windows)) {
      outcome = yield* cleanWindowsCandidate(folder, inUse, windows.value);
    } else if (Option.isSome(flock)) {
      outcome = yield* cleanUnixCandidate(folder, inUse, uid, flock.value);
    }
    if (outcome.kind === "removed") removed += 1;
    else if (outcome.kind === "kept") kept.push(folder);
    else if (outcome.kind === "failed") {
      failures.push(
        inUse
          ? { folder, reason: outcome.reason, used: true }
          : { folder, reason: outcome.reason },
      );
    }
  }
  return { removed, kept, failures };
});
