import { describe, expect, test } from "bun:test";
import {
  errorsIn,
  inPickingOrder,
  isScript,
  pick,
  plantedText,
} from "../src/generate.ts";

const every = (source: string) =>
  new Set(source.split("\n").map((_, index) => index + 1));

// What each error in the code turns it into, as `line: code`.
const planted = (source: string, file = "a.ts") =>
  errorsIn(file, source, every(source)).map(
    (error) => `${String(error.line)}: ${plantedText(source, error)}`,
  );

describe("the errors for a piece of code", () => {
  for (const [source, ...expected] of [
    ["f = a === b", "f = (a !== b)"],
    ["f = a != b", "f = (a == b)"],
    ["f = a < b", "f = (a <= b)"],
    ["f = a >= b", "f = (a > b)"],
    ["f = a && b", "f = (a || b)"],
    ["f = a || b", "f = (a && b)"],
    ["f = a ?? b", "f = (a)"],
    ["f = a - b", "f = (a + b)"],
    ["f = a + b", "f = (a - b)"],
    ["f = a * b", "f = (a / b)"],
    ["f = (a) < (b)", "f = ((a) <= (b))"],
    ["f = !a", "f = (a)"],
    ["f = true", "f = (false)"],
    ["f = 10_000", "f = (10001)"],
    ["f = a ? b : c", "f = (!(a)) ? b : c"],
  ] as const) {
    test(`${source} in a value`, () => {
      expect(planted(`const ${source};`)).toEqual(
        expected.map((text) => `1: const ${text};`),
      );
    });
  }

  for (const [source, ...expected] of [
    ["if (a) b;", "if ((!(a))) b;"],
    // Turning the comparison round and negating the condition are the same error.
    ["if (a === b) c;", "if ((a !== b)) c;"],
    ["if (!a) b;", "if ((a)) b;"],
    ["while (a) b;", "while ((false)) b;"],
    ["return a;", "return (undefined);"],
    ["return;", ";"],
    ["return null;"],
    ["return true;", "return (false);"],
    ["throw a;", ";"],
    ["a();", ";"],
    ["a = b;", ";"],
    ["await a;", ";"],
    ["a;"],
    ['a = "x" + b;', ";"],
    ["console.log(1 + 2);"],
    ["const a: Record<1, true> = b as 2;"],
    ["enum A { b = 1 }"],
    ["const a = { 1: b };"],
    ["type A = 1 | 2;"],
    ["declare const a: 1;"],
  ] as const) {
    test(`${source} as a statement`, () => {
      expect(planted(source)).toEqual(expected.map((text) => `1: ${text}`));
    });
  }

  test("an arrow function loses its value, and a function type loses nothing", () => {
    expect(planted("const f = (a: () => 1) => g(a);")).toEqual([
      "1: const f = (a: () => 1) => (undefined);",
    ]);
  });

  test("no error makes a while loop run for ever: its steps and the parts of its condition stay", () => {
    const loop =
      "while (a > 1) {\n  b += c;\n  d(() => {\n    b = c;\n  });\n}";
    const lines = errorsIn("a.ts", loop, every(loop)).map(({ line }) => line);
    expect(lines).toEqual([1, 3, 4]);
    const counted = "for (let a = b; a < c; a += d) {\n  e = a;\n}";
    expect(
      errorsIn("a.ts", counted, every(counted)).map(({ says }) => says),
    ).toEqual([
      "`a < c` became `false`",
      "`a < c` became `a <= c`",
      "`e = a;` was removed",
    ]);
  });

  test("JSX and plain JavaScript are read too", () => {
    const [error = ""] = planted("const a = <b>{c && <d />}</b>;", "a.tsx");
    expect(error).toBe("1: const a = <b>{(c || <d />)}</b>;");
    expect(planted("module.exports = a > b;", "a.cjs")).toContain(
      "1: module.exports = (a >= b);",
    );
    expect(() => planted("const = ;")).toThrow();
  });

  test("an error can't become a call of what the line above ends with", () => {
    expect(planted("let c = d\na && b()")).toEqual([]);
    expect(planted("let c = d;\na && b()")).toEqual([
      "2: let c = d;\n(a || b())",
    ]);
  });

  test("an error belongs to the line of its operator, and only changed lines hold one", () => {
    const source = "const f =\n  a\n  === b;\nconst g = c < d;";
    expect(errorsIn("a.ts", source, new Set([3]))).toMatchObject([
      { line: 3, says: "`a === b` became `a !== b`" },
    ]);
    expect(errorsIn("a.ts", source, new Set([2]))).toEqual([]);
  });

  test("the names that hold code are those of JavaScript and TypeScript", () => {
    expect(["a.ts", "a.mjs", "a.cts", "a.jsx"].filter(isScript)).toHaveLength(
      4,
    );
    expect(["a.d.ts", "a.d.mts", "a.py", "a.json"].filter(isScript)).toEqual(
      [],
    );
  });
});

describe("the choice of errors", () => {
  const source = "f(a < 1 && b);\ng(c > 2);\nh(d);\n";
  const sources = new Map([["a.ts", source]]);
  const all = errorsIn("a.ts", source, every(source));
  const line = ({ line: number }: { readonly line: number }) => number;

  test("each line gets one before a line gets a second", () => {
    expect(all.length).toBeGreaterThan(6);
    expect(new Set(pick(all, sources, 3).map(line))).toEqual(
      new Set([1, 2, 3]),
    );
    expect(pick(all, sources, 100)).toHaveLength(all.length);
  });

  test("lines added above don't change it, and neither does the order they are found in", () => {
    const moved = `// one\n// two\n${source}`;
    const after = errorsIn("a.ts", moved, every(moved));
    const says = (errors: typeof all) =>
      inPickingOrder(errors).map((error) => error.says);
    expect(says(after)).toEqual(says(all));
    expect(says(all.toReversed())).toEqual(says(all));
  });

  test("each kind of file is read as its own language", () => {
    for (const [file, code] of [
      ["a.ts", "export const f = <T>(a: T) => g(a);"],
      ["a.tsx", "export const f = (a: number) => <b>{a}</b>;"],
      ["a.js", "export const f = (a) => <b>{a}</b>;"],
    ] as const) {
      const errors = errorsIn(file, code, every(code));
      expect([file, pick(errors, new Map([[file, code]]), 9)]).toEqual([
        file,
        [...errors],
      ]);
      expect(errors).toHaveLength(1);
    }
  });

  test("an error that compiles to the same code, or to that of another one, isn't picked", () => {
    const [first] = all;
    if (first === undefined) throw new Error("no error");
    const same = {
      ...first,
      text: source.slice(first.start, first.end),
      key: "same",
    };
    expect(pick([same], sources, 10)).toEqual([]);
    expect(pick([first, { ...first, key: "twin" }], sources, 10)).toHaveLength(
      1,
    );
  });
});
