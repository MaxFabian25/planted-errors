import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Effect, Schema } from "effect";

const revision = Schema.Struct({ sha: Schema.String });
const isPullRequest = Schema.is(
  Schema.Struct({
    pull_request: Schema.Struct({ base: revision, head: revision }),
  }),
);

const decodeEventJson = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Unknown),
  { onExcessProperty: "error" },
);

const docsOnly = Effect.gen(function* () {
  const { BASE_SHA, GITHUB_SHA, GITHUB_EVENT_PATH } = process.env;
  if (!BASE_SHA || !GITHUB_SHA || !GITHUB_EVENT_PATH) return false;
  const rawEvent = yield* Effect.try({
    try: () => readFileSync(GITHUB_EVENT_PATH, "utf8"),
    catch: () => "EventUnavailable",
  });
  const event: unknown = yield* decodeEventJson(rawEvent).pipe(
    Effect.mapError(() => "EventUnavailable"),
  );
  if (!isPullRequest(event) || event.pull_request.base.sha !== BASE_SHA)
    return false;

  const git = (...args: Array<string>) =>
    Effect.try({
      try: () =>
        execFileSync("git", ["--no-replace-objects", ...args], {
          encoding: "utf8",
        }),
      catch: () => "GitUnavailable",
    });
  const merge = yield* git("show", "-s", "--format=%H %P", "HEAD");
  const expected = [GITHUB_SHA, BASE_SHA, event.pull_request.head.sha].join(
    " ",
  );
  if (merge.trim() !== expected) return false;
  const diff = yield* git(
    "diff",
    "--raw",
    "--no-renames",
    "--no-ext-diff",
    "--ignore-submodules=none",
    "-z",
    BASE_SHA,
    "HEAD",
    "--",
  );
  return /^(?::100644 100644 [a-f0-9]+ [a-f0-9]+ M\0(?:AGENTS|README)\.md\0)+$/.test(
    diff,
  );
});

process.exitCode = Effect.runSync(
  docsOnly.pipe(Effect.orElseSucceed(() => false)),
)
  ? 0
  : 1;
