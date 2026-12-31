// Runs in the tool's process, before the tool. Right before the step that STEP names, it commits another version of the
// code, as another program can at any moment. A step is a call that starts a program or reads or copies a file of ROOT.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";

const {
  STEP = "",
  STEP_ROOT = "",
  STEP_LOG = "",
  STEP_CODE = "",
} = process.env;
const { spawnSync } = Bun;
const { appendFileSync, writeFileSync } = fs;

let steps = 0;
const step = (name: string) => {
  steps += 1;
  if (steps === Number(STEP)) {
    const files: unknown = JSON.parse(STEP_CODE);
    for (const [file, text] of Object.entries(files ?? {})) {
      writeFileSync(path.join(STEP_ROOT, file), String(text));
    }
    const git = ["git", "-C", STEP_ROOT, "-c", "user.name=t"];
    spawnSync([
      ...git,
      "-c",
      "user.email=t@example.com",
      "commit",
      "-qam",
      "b",
    ]);
  }
  appendFileSync(STEP_LOG, `${name}\n`);
};

const announce = <Name extends string>(
  owner: Record<Name, (...args: never) => unknown>,
  name: Name,
  isStep: (first: unknown) => boolean,
) => {
  const real = owner[name];
  Object.defineProperty(owner, name, {
    value: (...args: ReadonlyArray<unknown>) => {
      if (isStep(args[0])) step(name);
      const result: unknown = Reflect.apply(real, owner, args);
      return result;
    },
  });
};

const inRoot = (file: unknown) => String(file).startsWith(STEP_ROOT);
for (const name of ["copyFileSync", "readdirSync", "readFileSync"] as const) {
  announce(fs, name, inRoot);
}
announce(Bun, "spawnSync", () => true);
announce(Bun, "spawn", () => true);
syncBuiltinESMExports();
