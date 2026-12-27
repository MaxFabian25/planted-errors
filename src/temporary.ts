import { dlopen, FFIType, ptr } from "bun:ffi";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Option } from "effect";
import { deleteFolder, message, PlantError, resolved } from "./files.ts";

export const LOCK_NAME = ".planted-errors-lock";
export const LOCK_MARKER = "planted-errors-lock-v1\n";

const PREFIX = "plant-";
const MARKER = Buffer.from(LOCK_MARKER, "utf8");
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
}

export interface CleanupResult {
  readonly removed: number;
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

const readExactMarker = (fd: number) =>
  Effect.try({
    try: () => {
      const buffer = Buffer.alloc(MARKER.length + 1);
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
      return (
        total === MARKER.length &&
        buffer.subarray(0, MARKER.length).equals(MARKER)
      );
    },
    catch: toPlantError,
  });

// Deletes everything inside `folder` except the lock file, so a kill mid-deletion still leaves the folder marked for
// the next start to finish.
const deleteContentsExceptLock = (folder: string) =>
  Effect.try({
    try: () => {
      if (process.platform !== "win32") {
        try {
          fs.chmodSync(folder, 0o700);
        } catch {
          // Leave permission errors for readdirSync below.
        }
      }
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        if (entry.name === LOCK_NAME) continue;
        const child = path.join(folder, entry.name);
        if (entry.isDirectory()) {
          deleteFolder(child);
        } else {
          try {
            fs.rmSync(child, { force: true });
          } catch {
            if (entry.isFile()) fs.chmodSync(child, 0o600);
            fs.rmSync(child, { force: true });
          }
        }
      }
    },
    catch: toPlantError,
  });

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
        let offset = 0;
        while (offset < MARKER.length) {
          offset += fs.writeSync(
            fd,
            MARKER,
            offset,
            MARKER.length - offset,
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
      ptr(MARKER),
      MARKER.length,
      ptr(written),
      null,
    );
    return result !== 0 && written[0] === MARKER.length;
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
  const lockPath = path.join(folder.path, LOCK_NAME);
  yield* Effect.gen(function* () {
    const exists = yield* Effect.sync(() => fs.existsSync(folder.path));
    if (!exists) return;
    yield* deleteContentsExceptLock(folder.path);
    if (process.platform === "win32") {
      yield* Effect.sync(folder.close);
      yield* Effect.try({
        try: () => {
          fs.rmSync(lockPath, { force: true });
          deleteFolder(folder.path);
        },
        catch: toPlantError,
      });
    } else {
      // Check that the parent allows removing `folder` before unlinking the mark, so a failed delete leaves it marked.
      yield* Effect.try({
        try: () => {
          fs.accessSync(path.dirname(folder.path), fs.constants.W_OK);
          fs.rmSync(lockPath, { force: true });
          fs.rmdirSync(folder.path);
        },
        catch: toPlantError,
      });
    }
  }).pipe(Effect.ensuring(Effect.sync(folder.close)));
});

type CleanOutcome =
  | { readonly kind: "skip" }
  | { readonly kind: "removed" }
  | { readonly kind: "failed"; readonly reason: string };

const SKIP: CleanOutcome = { kind: "skip" };
const REMOVED: CleanOutcome = { kind: "removed" };

const cleanUnixCandidate = Effect.fnUntraced(function* (
  folderPath: string,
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
    const matched = yield* readExactMarker(fd);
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

    return yield* deleteContentsExceptLock(folderPath).pipe(
      Effect.andThen(
        Effect.try({
          try: () => {
            fs.accessSync(path.dirname(folderPath), fs.constants.W_OK);
            fs.unlinkSync(lockPath);
            fs.rmdirSync(folderPath);
          },
          catch: toPlantError,
        }),
      ),
      Effect.as(REMOVED),
      Effect.catchTag("PlantError", (error) =>
        Effect.succeed<CleanOutcome>({ kind: "failed", reason: error.message }),
      ),
    );
  }).pipe(
    Effect.catchTag("PlantError", () => Effect.succeed(SKIP)),
    Effect.ensuring(closeFd),
  );
});

const cleanWindowsCandidate = Effect.fnUntraced(function* (
  folderPath: string,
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
    const matched = yield* Effect.sync(() => {
      const buffer = Buffer.alloc(MARKER.length + 1);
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
        readCount[0] === MARKER.length &&
        buffer.subarray(0, MARKER.length).equals(MARKER)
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

    return yield* deleteContentsExceptLock(folderPath).pipe(
      Effect.andThen(Effect.sync(close)),
      Effect.andThen(
        Effect.try({
          try: () => {
            try {
              fs.unlinkSync(lockPath);
            } catch (error) {
              if (
                error instanceof Error &&
                "code" in error &&
                error.code === "ENOENT"
              ) {
                return false;
              }
              return error;
            }
            deleteFolder(folderPath);
            return true;
          },
          catch: toPlantError,
        }),
      ),
      Effect.map((result): CleanOutcome => {
        if (result === true) return REMOVED;
        if (result === false) return SKIP;
        return { kind: "failed", reason: message(result) };
      }),
      Effect.catchTag("PlantError", (error) =>
        Effect.succeed<CleanOutcome>({ kind: "failed", reason: error.message }),
      ),
    );
  }).pipe(Effect.ensuring(Effect.sync(close)));
});

// Removes marked temporary folders left behind by dead runs in `baseDir`. Folders owned by another user, symlinks,
// folders without a valid mark, and folders whose lock is held by a live run are left alone.
export const cleanTemporaryFolders = Effect.fnUntraced(function* (
  baseDir?: string,
  currentUid?: number,
): Effect.fn.Return<CleanupResult> {
  const resolvedBase =
    baseDir ??
    (yield* defaultBaseDir.pipe(
      Effect.catchTag("PlantError", () => Effect.succeed("")),
    ));
  if (resolvedBase === "") return { removed: 0, failures: [] };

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

  let removed = 0;
  const failures: Array<CleanupFailure> = [];
  if (process.platform === "win32") {
    const api = yield* win32Api;
    if (Option.isNone(api)) return { removed: 0, failures: [] };
    for (const entry of entries) {
      if (!entry.name.startsWith(PREFIX) || !entry.isDirectory()) continue;
      const folderPath = path.join(resolvedBase, entry.name);
      const outcome = yield* cleanWindowsCandidate(folderPath, api.value);
      if (outcome.kind === "removed") removed += 1;
      else if (outcome.kind === "failed") {
        failures.push({ folder: folderPath, reason: outcome.reason });
      }
    }
    return { removed, failures };
  }

  const api = yield* unixFlock;
  if (Option.isNone(api)) return { removed: 0, failures: [] };
  for (const entry of entries) {
    if (!entry.name.startsWith(PREFIX) || !entry.isDirectory()) continue;
    const folderPath = path.join(resolvedBase, entry.name);
    const outcome = yield* cleanUnixCandidate(folderPath, uid, api.value);
    if (outcome.kind === "removed") removed += 1;
    else if (outcome.kind === "failed") {
      failures.push({ folder: folderPath, reason: outcome.reason });
    }
  }
  return { removed, failures };
});
