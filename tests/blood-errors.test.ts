import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  bloodManifest,
  errorsInBlood,
  markedSources,
  marksIn,
} from "../src/blood.ts";
import { Effect, Result } from "effect";
import { pick, plantedText } from "../src/generate.ts";

const every = (source: string) =>
  new Set(source.split("\n").map((_, index) => index + 1));
const errors = (source: string, lines = every(source)) =>
  Result.getOrThrow(errorsInBlood("a.blood", source, lines));

// What each error makes of the code, sorted.
const planted = (source: string) =>
  errors(source)
    .map((error) => plantedText(source, error))
    .sort();

describe("the errors for Blood code", () => {
  for (const [source, ...expected] of [
    ["let f = a == b", "let f = a != b"],
    ["let f = a.b != c.d()", "let f = a.b == c.d()"],
    ["let f = a && b", "let f = a || b"],
    ["let f = a || b", "let f = a && b"],
    ["let f = !a.b(c)", "let f = a.b(c)"],
    ["if a { b }", "if !(a) { b }"],
    ["if a < b { c } else { d }", "if !(a < b) { c } else { d }"],
    ["if x is .None { a }", "if !(x is .None) { a }"],
    ["if x is .Some(_) { a }", "if !(x is .Some(_)) { a }"],
    ["match x { n if a => 1, _ => 2 }", "match x { n if !(a) => 1, _ => 2 }"],
    // Turning the comparison round and negating the condition are the same error.
    ["if a == b { c }", "if a != b { c }"],
    ["if !a { c }", "if a { c }"],
    ["if a && b { c }", "if !(a && b) { c }", "if a || b { c }"],
    ["if a(b == c) { d }", "if !(a(b == c)) { d }", "if a(b != c) { d }"],
    // The name `v` holds only where the whole condition does.
    ["if x is .Some(v) && v { c }"],
    ["if a && x is .Some(v) { v }"],
    ["if a && b && x is .Some(v) { v }"],
    ["if a && (x is .Some(v)) { v }"],
    ["let f = !(x is .Some(v)) || v"],
    // These give no name that the rest needs.
    ["let f = a && x is .Some(_)", "let f = a || x is .Some(_)"],
    ["let f = a && x is .Ok(true)", "let f = a || x is .Ok(true)"],
    ["let f = !(a() is .Ok(true))", "let f = (a() is .Ok(true))"],
    ["let f = !a({ b => b is .Some(v) })", "let f = a({ b => b is .Some(v) })"],
    ["if x is .Quota { reset } { c }"],
    [
      "if x is .Quota { reset } && a == reset { c }",
      "if x is .Quota { reset } && a != reset { c }",
    ],
    ["if x is .Quota { .. } { c }", "if !(x is .Quota { .. }) { c }"],
    // A loop that never ends would only run into the time limit.
    ["while a && b != c { d }"],
    ["while { let a = b; a == c } { d }"],
    ["while a == try { b } catch { c => d } { e }"],
    // The bracket ends the condition of a comprehension.
    ["let f = [x for x in y if a]", "let f = [x for x in y if !(a)]"],
    [
      "let f = [x for x in y if a(x) == b]",
      "let f = [x for x in y if a(x) != b]",
    ],
    [
      "let f = [x for x in y\n if a { b }]",
      "let f = [x for x in y\n if !(a { b })]",
    ],
    // Without a `for`, the `if` on a new line is the next entry of a list.
    [
      "let f = [a\n if b { a } else { false }]",
      "let f = [a\n if !(b) { a } else { false }]",
    ],
    // Blocks and closures in the condition belong to it, whatever follows them.
    [
      "let f = [x for x in xs if ys.any { y => y == x }]",
      "let f = [x for x in xs if !(ys.any { y => y == x })]",
      "let f = [x for x in xs if ys.any { y => y != x }]",
    ],
    [
      "let f = [x for x in xs if ys.map { y => y.a }.contains(x)]",
      "let f = [x for x in xs if !(ys.map { y => y.a }.contains(x))]",
    ],
    [
      "let f = [x for x in xs if if x { a } else { b }]",
      "let f = [x for x in xs if !(if x { a } else { b })]",
      "let f = [x for x in xs if if !(x) { a } else { b }]",
    ],
    [
      "let f = [if x { a } else { b } for x in xs]",
      "let f = [if !(x) { a } else { b } for x in xs]",
    ],
    [
      "let f = [x for x in if a { b } else { c }]",
      "let f = [x for x in if !(a) { b } else { c }]",
    ],
    [
      "let f = [x for x in y[0] if (a) < z.count { b => b }]",
      "let f = [x for x in y[0] if !((a) < z.count { b => b })]",
    ],
    // A name from a branch stays in that branch, so the condition can turn round.
    [
      "let f = [x for x in xs if if x is .A { a } { a } else { b }]",
      "let f = [x for x in xs if !(if x is .A { a } { a } else { b })]",
    ],
    [
      "let f = [x for x in xs if if x is .A { a } else if x is .B { b } else { c }]",
      "let f = [x for x in xs if !(if x is .A { a } else if x is .B { b } else { c })]",
      "let f = [x for x in xs if if !(x is .A) { a } else if x is .B { b } else { c }]",
      "let f = [x for x in xs if if x is .A { a } else if !(x is .B) { b } else { c }]",
    ],
    [
      "let f = [x for x in xs if match x is .A { true => b, _ => c }]",
      "let f = [x for x in xs if !(match x is .A { true => b, _ => c })]",
    ],
    ["let f = [v for x in xs if x is .Some(v)]"],
    [
      "let f = [v for x in xs if a.match(b) && x is .Some(v) && c.d { e => e }]",
    ],
    // A pattern keeps its fields, also with a lowercase name or a path.
    ["if x is .first { .. } { c }", "if !(x is .first { .. }) { c }"],
    ["if x is a.B.first { .. } { c }", "if !(x is a.B.first { .. }) { c }"],
    ["if x is .first { b } && b { c }"],
    // Raw text is a whole value, so the body follows it.
    ['if a < r#"b"# { c }', 'if !(a < r#"b"#) { c }'],
    ['while a != r##"b"## { return !c }', 'while a != r##"b"## { return c }'],
    // With `r#` before it, a keyword is a name.
    ["if a.r#match { c }", "if !(a.r#match) { c }"],
    ["while r#match { return !c }", "while r#match { return c }"],
    // A method can have the name of a keyword.
    ["if a.match(b) { c }", "if !(a.match(b)) { c }"],
    // A closure without parameters.
    ["let f = || a"],
    ["let f = a <= b"],
  ] as const) {
    test(source, () => {
      expect(planted(source)).toEqual([...expected]);
    });
  }

  for (const [what, source] of [
    ["a comment", "// if a == b && !c"],
    ["text", 'let f = "a == b \\" && !c"'],
    ["code inside a text", 'let f = "a ${g("}") == b} c"'],
    ["a block of code inside a text", 'let f = "${g({ a })} == b"'],
    ["raw text", 'let f = r#"a " == b"#'],
    ["a block of text", 'let f = """\n  a "" == b\n  """'],
    ["a character", "let f = ['!', '\\'', '\"', '&']"],
    ["a test beside the code", 'test "says {" { assert a == b }'],
  ] as const) {
    test(`${what} holds none, and what follows it does`, () => {
      expect(
        errors(`${source}\nlet g = c == d\n`).map(({ says }) => says),
      ).toEqual(["`c == d` became `c != d`"]);
    });
  }

  test("a changed line has errors, and the others have none", () => {
    const source = "let a = b == c\nlet d = e == f\n";
    expect(errors(source, new Set([2])).map(({ line }) => line)).toEqual([2]);
  });

  test("a long condition is shown around the place that changed", () => {
    const long = "a_name_that_is_long(with, arguments)";
    const [first] = errors(`let f = ${long} && ${long} && b\n`);
    expect(first?.says).toBe(
      "`…ame_that_is_long(with, arguments) && a_name_that_is_long(with, argumen…` became `…ame_that_is_long(with, arguments) || a_name_that_is_long(with, argumen…`",
    );
  });

  test("code that the tool can't read stops it", () => {
    expect(() => errors("if a { b")).toThrow("the brackets don't match");
    expect(() => errors('let a = "b')).toThrow("a string has no end");
  });

  test("a mark stands around a bool at each error", () => {
    const marked = (source: string) =>
      markedSources(new Map([["a.blood", source]]), errors(source)).get(
        "a.blood",
      );
    const mark = (at: number, value: string) =>
      `({ dbg("planted-error:${String(at)};")\n${value} })`;
    expect(marked("return a.b == c")).toBe(`return ${mark(0, "a.b == c")}`);
    expect(marked("let f = A { a: b == c, d }")).toBe(
      `let f = A { a: ${mark(0, "b == c")}, d }`,
    );
    expect(marked("let f = a == .B { c: 1 } || d")).toBe(
      `let f = ${mark(0, mark(1, "a == .B { c: 1 }"))} || d`,
    );
    expect(marked("if a && !b { c }")).toBe(
      `if ${mark(0, `${mark(1, "a")} && ${mark(2, "!b")}`)} { c }`,
    );
    expect(marked("if a == B { c }")).toBe(`if ${mark(0, "a == B")} { c }`);
    // A line that ends with an operator goes on in the next one.
    expect(marked("let f = a +\nb == c")).toBe(
      `let f = ${mark(0, "a +\nb == c")}`,
    );
    // A closure after a call belongs to the call. The body of a `match` looks the same and doesn't.
    expect(marked("let f = a == b.count { c => c }")).toBe(
      `let f = ${mark(0, "a == b.count { c => c }")}`,
    );
    expect(marked("let f = !a.map { b => b }.has(c)")).toBe(
      `let f = ${mark(0, "!a.map { b => b }.has(c)")}`,
    );
    expect(marked("let f = !a { => b }")).toBe(
      `let f = ${mark(0, "!a { => b }")}`,
    );
    expect(marked("let f = !a\n{ b => c }")).toBe(
      `let f = ${mark(0, "!a")}\n{ b => c }`,
    );
    expect(marked("let f = !a\n(b)")).toBe(`let f = ${mark(0, "!a")}\n(b)`);
    expect(marked("match a == b { c => d }")).toBe(
      `match ${mark(0, "a == b")} { c => d }`,
    );
    expect(marked("match !a { b => c }")).toBe(
      `match ${mark(0, "!a")} { b => c }`,
    );
    expect(marked("if !a { b.each { c => c } }")).toBe(
      `if ${mark(0, "!a")} { b.each { c => c } }`,
    );
    // The arms of an inner `match` or `catch` aren't those of the outer `match`.
    for (const inner of [
      "match a { true => a, _ => b }",
      "try { if a { fail Choice.second }; b } catch { _ => b }",
    ]) {
      const source = `match ${inner} &&\n!b { true => b, _ => a }`;
      expect(
        markedSources(
          new Map([["a.blood", source]]),
          errors(source, new Set([2])),
        ).get("a.blood"),
      ).toBe(`match ${inner} &&\n${mark(0, "!b")} { true => b, _ => a }`);
    }
    // Blood allows no code with effects there.
    expect(marked("match a { b if !c => 1 }")).toBeUndefined();
  });

  test("the marks that a run printed are read", () => {
    expect(
      marksIn('a.blood:1: \\"planted-error:12;\\"\\nplanted-error:3;'),
    ).toEqual(new Set([12, 3]));
  });

  test("the tool picks each error once and in the same order", () => {
    const source = "let f = a == b && !c\nlet g = d != e\n";
    const picked = pick(errors(source), new Map([["a.blood", source]]), 9);
    expect(picked).toHaveLength(4);
    // One for each line before a line gets a second one.
    expect(new Set(picked.slice(0, 2).map(({ line }) => line)).size).toBe(2);
    expect(pick(errors(source), new Map([["a.blood", source]]), 9)).toEqual(
      picked,
    );
  });
});

describe("what Blood loads for a file", () => {
  let root = "";
  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "plant-manifest-")),
    );
    for (const [file, text] of Object.entries({
      "workspace.blood": 'Workspace { members: ["one", "lib/two"] }',
      "one/package.blood": "",
      "lib/two/package.blood": "",
      "alone/package.blood": "",
      "other/a.blood": "",
    })) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  for (const [file, manifest] of [
    ["one/src/a.blood", "workspace.blood"],
    ["lib/two/a.blood", "workspace.blood"],
    ["alone/src/a.blood", "alone/package.blood"],
    ["other/a.blood", undefined],
  ] as const) {
    test(`${file} belongs to ${manifest ?? "nothing"}`, () => {
      expect(Effect.runSync(bloodManifest(root, path.join(root, file)))).toBe(
        manifest && path.join(root, manifest),
      );
    });
  }
});
