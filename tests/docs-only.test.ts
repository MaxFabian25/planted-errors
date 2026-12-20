import { execFileSync } from "node:child_process";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";

test("only verified edits to existing guides can skip the integration suite", () => {
  using repo = mkdtempDisposableSync(join(tmpdir(), "docs-only-"));
  const cwd = repo.path;
  const env = {
    PATH: process.env["PATH"],
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_COMMITTER_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  const git = (...args: Array<string>) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const write = (name: string, value: string) =>
    writeFileSync(join(cwd, name), value);
  git("init", "-q");
  write("README.md", "old");
  write("AGENTS.md", "old");
  write("price.ts", "old");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  const check = (stale = false) => {
    const tree = git("write-tree");
    const head = git("commit-tree", tree, "-p", base, "-m", "change");
    const merge = git(
      "commit-tree",
      tree,
      "-p",
      base,
      "-p",
      head,
      "-m",
      "merge",
    );
    git("update-ref", "HEAD", merge);
    const event = join(cwd, ".git", "event.json");
    writeFileSync(
      event,
      JSON.stringify({
        action: "synchronize",
        pull_request: {
          number: 7,
          base: { sha: base },
          head: { sha: stale ? base : head, ref: "topic" },
        },
      }),
    );
    return Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        join(import.meta.dirname, "../scripts/docs-only.ts"),
      ],
      {
        cwd,
        env: {
          ...env,
          BASE_SHA: base,
          GITHUB_SHA: merge,
          GITHUB_EVENT_PATH: event,
        },
      },
    ).exitCode;
  };

  write("README.md", "new");
  git("add", "README.md");
  expect(check()).toBe(0);
  expect(check(true)).toBe(1);
  write("AGENTS.md", "new");
  git("add", "AGENTS.md");
  expect(check()).toBe(0);
  write("price.ts", "new");
  git("add", "price.ts");
  expect(check()).toBe(1);
  git("read-tree", base);
  expect(check()).toBe(1);
  git("update-index", "--chmod=+x", "README.md");
  expect(check()).toBe(1);
  git("update-index", "--force-remove", "README.md");
  expect(check()).toBe(1);
});
