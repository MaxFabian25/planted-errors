import * as fs from "node:fs";
import { Context, Effect, Exit, Layer } from "effect";

// Writes each piece of text straight to its file descriptor, so that stdout and stderr keep the order they were
// written in when a caller sends both into one stream, as a terminal would show them.
const writeAll = (fd: number, text: string) => {
  const bytes = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < bytes.length) {
    try {
      offset += fs.writeSync(fd, bytes, offset);
    } catch (error) {
      // A pipe that Bun opened non-blocking refuses a write while it is full; wait for the reader and retry.
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "EAGAIN"
      ) {
        Bun.sleepSync(1);
        continue;
      }
      throw error;
    }
  }
};

export class Stdio extends Context.Service<
  Stdio,
  {
    readonly out: (text: string) => Effect.Effect<void>;
    readonly err: (text: string) => Effect.Effect<void>;
  }
>()("planted-errors/stdio") {
  static readonly layer = Layer.succeed(
    Stdio,
    Stdio.of({
      out: (text) =>
        Effect.sync(() => {
          writeAll(1, text);
        }),
      err: (text) =>
        Effect.sync(() => {
          writeAll(2, text);
        }),
    }),
  );
}

// A Stdio that records every write in order, for tests.
export const recordingStdio = () => {
  const writes: Array<{
    readonly stream: "out" | "err";
    readonly text: string;
  }> = [];
  const layer = Layer.succeed(
    Stdio,
    Stdio.of({
      out: (text) =>
        Effect.sync(() => {
          writes.push({ stream: "out", text });
        }),
      err: (text) =>
        Effect.sync(() => {
          writes.push({ stream: "err", text });
        }),
    }),
  );
  const text = (stream?: "out" | "err") =>
    writes
      .filter((write) => stream === undefined || write.stream === stream)
      .map((write) => write.text)
      .join("");
  return { layer, writes, text };
};

// The lines of a text, without the empty one after a final line break.
export const splitLines = (text: string): Array<string> => {
  if (text === "") {
    return [];
  }
  const parts = text.split(/\r\n|\n|\r/);
  if (parts.at(-1) === "") {
    parts.pop();
  }
  return parts;
};

// The signals that stop a script, with the exit status each one gives: Ctrl-C, a closed terminal and a kill.
const STOPS = { SIGINT: 130, SIGHUP: 129, SIGTERM: 143 };

// Runs a script's program and exits with the status it returns. A defect prints its cause and exits 1. A signal in
// STOPS interrupts the program, so that it stops what it started and deletes its folders before it exits. The
// listeners stay, because a second Ctrl-C would otherwise end the script before it has deleted them.
export const runScript = <E>(program: Effect.Effect<number, E, Stdio>) => {
  const stopping = new AbortController();
  let stopped = 0;
  for (const [signal, status] of Object.entries(STOPS)) {
    process.on(signal, () => {
      stopped ||= status;
      stopping.abort();
    });
  }
  Effect.runPromiseExit(program.pipe(Effect.provide(Stdio.layer)), {
    signal: stopping.signal,
  }).then(
    (exit) => {
      if (stopped !== 0) {
        process.exit(stopped);
      }
      if (Exit.isSuccess(exit)) {
        process.exit(exit.value);
      }
      writeAll(2, `${String(exit.cause)}\n`);
      process.exit(1);
    },
    (error: unknown) => {
      writeAll(2, `${String(error)}\n`);
      process.exit(1);
    },
  );
};
