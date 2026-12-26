import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isUnder } from "./files.ts";

const isBelow = (file: string, folder: string) =>
  file !== folder && isUnder(file, folder);

// Where this machine has something mounted, with the kind of its file system. The last mount on a folder counts.
const mounts = () =>
  new Map(
    fs
      .readFileSync("/proc/self/mountinfo", "utf8")
      .split("\n")
      .flatMap((line): Array<[string, string]> => {
        const [, , , , folder] = line.split(" ");
        const [, kind] = / - (\S+)/.exec(line) ?? [];
        if (folder === undefined || kind === undefined) return [];
        const name = folder.replace(/\\(\d{3})/g, (_, octal: string) =>
          String.fromCharCode(Number.parseInt(octal, 8)),
        );
        return [[name, kind]];
      }),
  );

// These hold neither sockets nor named pipes, and Linux can't lay an overlay over most of them.
const HOLDS_FILES_ONLY =
  /^(?:autofs|erofs|exfat|fuseblk|iso9660|msdos|ntfs3?|squashfs|udf|vfat)$/;
// A sandbox has its own of these, except /sys, which holds only the kernel's files, and /usr, which holds only programs.
const LEFT_ALONE = new Set(["/dev", "/proc", "/run", "/sys", "/tmp", "/usr"]);

const mayEnter = (folder: string) => {
  try {
    fs.accessSync(folder, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const namesIn = (folder: string) => {
  try {
    return fs.readdirSync(folder);
  } catch {
    return []; // a folder that the user can enter but not list
  }
};

const statusOf = (file: string) => {
  try {
    return fs.lstatSync(file);
  } catch {
    return undefined; // such as a mount that a later one hides
  }
};

// The options of bwrap that cut the files outside off from the programs that use them. A read-only disk doesn't stop a
// run from connecting to a socket or writing to a named pipe on it. Under a read-only overlay, they are the run's own, and
// no program listens there. An overlay can't lie over a folder that holds another mount or `temporary`, so such a folder
// gets one for each folder in it. Those with a mount and the user's home are known also when the folder can't be listed, as
// with a /home of mode 711, or lists nothing, as an automount can.
export const cutOff = (
  top: string,
  temporary: string,
  empty: string,
  kinds: ReadonlyMap<string, string> = mounts(),
  home = os.homedir(),
) => {
  const apart = [...kinds.keys(), temporary];
  // `above` is the kind of file system that the folder above is on.
  const cut = (folder: string, above: string): ReadonlyArray<string> => {
    if (LEFT_ALONE.has(folder) || folder === temporary || !mayEnter(folder)) {
      return [];
    }
    const kind = kinds.get(folder) ?? above;
    if (!apart.some((file) => isBelow(file, folder))) {
      if (HOLDS_FILES_ONLY.test(kind)) return [];
      const over = ["--overlay-src", empty, "--overlay-src", folder];
      return [...over, "--ro-overlay", folder];
    }
    const names = new Set([
      ...namesIn(folder),
      ...[...apart, home]
        .filter((file) => isBelow(file, folder))
        .map((file) => path.relative(folder, file).split("/")[0] ?? ""),
    ]);
    return [...names].flatMap((name) => {
      const file = path.join(folder, name);
      const status = statusOf(file);
      if (status?.isDirectory()) return cut(file, kind);
      return status?.isSocket() || status?.isFIFO()
        ? ["--ro-bind", "/dev/null", file]
        : [];
    });
  };
  return cut(top, "");
};
