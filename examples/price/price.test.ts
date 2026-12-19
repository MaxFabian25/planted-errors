import { expect, test } from "bun:test";
import { Effect, Option } from "effect";
import { loadPrice } from "./price.ts";

test("tries again after a failed request", async () => {
  let calls = 0;
  const price = loadPrice(async () => {
    calls += 1;
    if (calls === 1) throw new Error("offline");
    return 50;
  });
  expect(await Effect.runPromise(price)).toEqual(Option.some(50));
});

test("gives up on a slow request", async () => {
  const price = loadPrice(() => new Promise(() => {}));
  expect(await Effect.runPromise(price)).toEqual(Option.none());
});
