import * as fs from "node:fs";
import * as path from "node:path";
import { Schema } from "effect";

export class PlantError extends Schema.TaggedError<
  PlantError,
  { readonly brand: unique symbol }
>()("PlantError", { message: Schema.String }) {}

export const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export const isUnder = (file: string, root: string) =>
  file === root ||
  file.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

export const isFile = (file: string) => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

// The file's path without symlinks. For a file that doesn't exist yet, that is its place in the nearest folder that does.
export const resolved = (file: string): string => {
  const absolute = path.resolve(file);
  const parent = path.dirname(absolute);
  try {
    return fs.realpathSync(absolute);
  } catch {
    return parent === absolute
      ? absolute
      : path.join(resolved(parent), path.basename(absolute));
  }
};

// A path as Git and import statements write it.
export const slashes = (file: string) => file.split(path.sep).join("/");

// Lets the tool delete what a folder holds. A symlink is left alone, because it can lead out of the folder.
export const makeWritable = (folder: string) => {
  fs.chmodSync(folder, 0o700);
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      makeWritable(path.join(folder, entry.name));
    }
  }
};

// Deletes a folder, also when a run left a read-only one in it.
export const deleteFolder = (folder: string) => {
  try {
    fs.rmSync(folder, { recursive: true, force: true });
  } catch {
    makeWritable(folder);
    fs.rmSync(folder, { recursive: true, force: true });
  }
};
