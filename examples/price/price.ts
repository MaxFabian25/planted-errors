import { Effect } from "effect";

export const loadPrice = (request: (signal: AbortSignal) => Promise<number>) =>
  Effect.tryPromise((signal) => request(signal)).pipe(
    Effect.retry({ times: 2 }),
    Effect.timeoutOption("1 second"),
  );
