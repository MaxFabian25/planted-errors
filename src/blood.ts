import * as fs from "node:fs";
import * as path from "node:path";
import { Effect, Option, Result, Schema } from "effect";
import { isFile, isUnder } from "./files.ts";
import type { Generated, Kind } from "./generate.ts";

export const isBlood = (file: string) => file.endsWith(".blood");
// The files that describe a package. They hold no code that runs.
const MANIFEST = /(?:^|\/)(?:package|workspace)\.blood$/;
export const isBloodCode = (file: string) =>
  isBlood(file) && !MANIFEST.test(file);

export class Unreadable extends Schema.TaggedError<
  Unreadable,
  { readonly brand: unique symbol }
>()("Unreadable", { message: Schema.String }) {}

interface Token {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly opensLine: boolean;
  // A string that goes on to the end of the file.
  readonly isOpen: boolean;
}

// Where the string that starts at `at` ends, or none when it has no end. Its `${...}` can hold strings of its own.
const endOfString = (source: string, at: number): number | undefined => {
  const raw = /^b?r(#*)"/.exec(source.slice(at, at + 20));
  if (raw) {
    const close = source.indexOf(`"${raw[1] ?? ""}`, at + raw[0].length);
    if (close === -1) return undefined;
    return close + 1 + (raw[1] ?? "").length;
  }
  const open = source.indexOf('"', at);
  const quote = source.startsWith('"""', open) ? '"""' : '"';
  let here = open + quote.length;
  while (here < source.length) {
    if (source.startsWith(quote, here)) return here + quote.length;
    if (source[here] === "\\") here += 2;
    else if (source.startsWith("${", here)) {
      let depth = 1;
      here += 2;
      while (depth > 0) {
        const [token] = nextToken(source, here);
        if (token === undefined) return undefined;
        if (token.text === "{") depth += 1;
        if (token.text === "}") depth -= 1;
        here = token.end;
      }
    } else here += 1;
  }
  return undefined;
};

const BLANK = /(?:\s|\/\/[^\n]*)*/y;
const STRING = /b?(?:r#*)?"/y;
const PLAIN =
  /'(?:\\(?:u\{[^}]*\}|x[0-9a-fA-F]{2}|.)|[^\\'])'|r#[\p{L}_][\p{L}\p{N}_]*|[\p{L}_][\p{L}\p{N}_]*|\d[\w]*(?:\.\d[\w]*)?|[=!]=|<=|>=|&&|\|\||=>|->|\?\?|\.\.=?|[-+*/%&|^]=|[^]/uy;
const matchAt = (pattern: RegExp, source: string, at: number) => {
  pattern.lastIndex = at;
  return pattern.exec(source)?.[0];
};

const nextToken = (source: string, from: number): [Token?] => {
  const blank = matchAt(BLANK, source, from) ?? "";
  const start = from + blank.length;
  if (start >= source.length) return [];
  const end =
    matchAt(STRING, source, start) === undefined
      ? start + (matchAt(PLAIN, source, start) ?? " ").length
      : endOfString(source, start);
  const opensLine = start === 0 || blank.includes("\n");
  const isOpen = end === undefined;
  const last = end ?? source.length;
  return [
    { text: source.slice(start, last), start, end: last, opensLine, isOpen },
  ];
};

const tokensOf = (source: string) => {
  const tokens: Array<Token> = [];
  let [token] = nextToken(source, 0);
  while (token !== undefined) {
    tokens.push(token);
    [token] = nextToken(source, token.end);
  }
  return tokens;
};

const CLOSES: Readonly<Record<string, string>> = {
  "(": ")",
  "[": "]",
  "{": "}",
};
// The other end of each bracket, by the place of its token, or none when they don't match.
const pairsOf = (tokens: ReadonlyArray<Token>) => {
  const pairs = new Map<number, number>();
  const open: Array<number> = [];
  for (const [at, { text }] of tokens.entries()) {
    if (text in CLOSES) open.push(at);
    else if (text === ")" || text === "]" || text === "}") {
      const from = open.pop();
      if (from === undefined || CLOSES[tokens[from]?.text ?? ""] !== text) {
        return undefined;
      }
      pairs.set(from, at);
      pairs.set(at, from);
    }
  }
  return open.length > 0 ? undefined : pairs;
};

const EQUALITY = new Set(["==", "!="]);
const LOGIC = new Set(["&&", "||"]);
const SWAPS: Readonly<Record<string, string>> = {
  "==": "!=",
  "!=": "==",
  "&&": "||",
  "||": "&&",
};
// What ends an operand on either side, besides a bracket and the start of a line.
const ENDS = new Set(
  "if while match return else fail let const in assert catch guard = => -> , : ; += -= *= /= %= |= &= ^= ??".split(
    " ",
  ),
);
// A line that starts or ends with one of these goes on with the same expression.
const JOINS = new Set(
  "&& || == != < > <= >= + - * / % . ?? is | & ^".split(" "),
);
const WORD = /^[\p{L}_]/u;

const LONGEST = 70;
const clip = (code: string) => {
  const line = code.replace(/\s+/g, " ").trim();
  return line.length > LONGEST ? `${line.slice(0, LONGEST)}…` : line;
};
// The code around an operator, so that a long line still shows the place that changed.
const HALF = 33;
const around = (left: string, operator: string, right: string) => {
  const plain = (side: string) => side.replace(/\s+/g, " ").trim();
  const [before, after] = [plain(left), plain(right)] as const;
  const from = before.length > HALF ? `…${before.slice(-HALF)}` : before;
  return `${from} ${operator} ${after.length > HALF ? `${after.slice(0, HALF)}…` : after}`;
};
const became = (from: string, to: string) =>
  `\`${clip(from)}\` became \`${clip(to)}\``;

// Every error that the tool knows for the changed lines of a Blood file. It knows the
// kinds that turn a decision round, because errors of other kinds rarely showed a gap in the tests of real changes.
export const errorsInBlood = (
  file: string,
  source: string,
  lines: ReadonlySet<number>,
): Result.Result<ReadonlyArray<Generated>, Unreadable> => {
  const tokens = tokensOf(source);
  if (tokens.at(-1)?.isOpen === true) {
    return Result.fail(new Unreadable({ message: "a string has no end" }));
  }
  const pairs = pairsOf(tokens);
  if (pairs === undefined) {
    return Result.fail(new Unreadable({ message: "the brackets don't match" }));
  }
  const textAt = (at: number) => tokens[at]?.text ?? "";
  const code = (from: number, to: number) =>
    source.slice(tokens[from]?.start, tokens[to]?.end);
  const newStatement = (at: number) =>
    tokens[at]?.opensLine === true &&
    !JOINS.has(textAt(at)) &&
    !JOINS.has(textAt(at - 1));

  // The first token of the operand before the operator at `at`, which is `at` itself when there is none.
  const startOfLeft = (at: number, stops: ReadonlySet<string>) => {
    let here = at;
    while (here > 0 && !newStatement(here)) {
      const before = textAt(here - 1);
      if (before in CLOSES || ENDS.has(before) || stops.has(before)) break;
      here = pairs.get(here - 1) ?? here - 1;
    }
    return here;
  };
  // Whether a value can end with the token at `at`. A `{` after any other token starts a value and no body.
  const endsValue = (at: number) => {
    const text = textAt(at);
    return (
      (/^b?r#+"/.test(text) || /[\p{L}\p{N}_)\]}"'?]$/u.test(text)) &&
      !ENDS.has(text) &&
      !JOINS.has(text) &&
      text !== "try"
    );
  };
  // Whether a `{` belongs to a value such as `.Other { code: 1 }` and opens no body.
  const isValue = (at: number) =>
    /^\p{Lu}/u.test(textAt(at - 1)) &&
    WORD.test(textAt(at + 1)) &&
    textAt(at + 2) === ":";
  // The `{` of each `match`. Its arms look like a closure.
  const matchBodies = new Set<number>();
  // Whether a `{` starts a closure for the call before it, as in `xs.any { x => x > 1 }`.
  const isClosure = (at: number) => {
    if (
      textAt(at) !== "{" ||
      tokens[at]?.opensLine === true ||
      matchBodies.has(at)
    ) {
      return false;
    }
    return atTop(at + 1, pairs.get(at) ?? at).includes("=>");
  };
  // The last token of the operand after the operator at `at`.
  const endOfRight = (at: number, stops: ReadonlySet<string>) => {
    let here = endOfBranches(at + 1) ?? at;
    while (here + 1 < tokens.length) {
      const next = textAt(here + 1);
      if (
        (next === "{" &&
          endsValue(here) &&
          !isValue(here + 1) &&
          !isClosure(here + 1)) ||
        /^[)\]}]$/.test(next) ||
        ENDS.has(next) ||
        stops.has(next) ||
        (here > at && newStatement(here + 1))
      ) {
        break;
      }
      here = pairs.get(here + 1) ?? here + 1;
    }
    return here;
  };
  // The last token of the condition in `[x for x in xs if a]`, or none when the `if` at `at` is another one. Only this `if`
  // stands right in a `[` and after a finished value. It has no body, so all up to the `]` is its condition.
  const endOfFilter = (at: number) => {
    if (!endsValue(at - 1)) return undefined;
    let here = at - 1;
    for (;;) {
      const other = pairs.get(here);
      if (here < 0) return undefined;
      if (other !== undefined && other > here) {
        return textAt(here) === "[" ? other - 1 : undefined;
      }
      here = (other ?? here) - 1;
    }
  };
  // Whether the name that ends at `at` is the pattern after an `is`, as in `x is .Quota` and `x is a.Limit.Quota`.
  const followsIs = (at: number) => {
    let first = at;
    while (
      textAt(first - 1) === "." &&
      WORD.test(textAt(first - 2)) &&
      textAt(first - 2) !== "is"
    ) {
      first -= 2;
    }
    return (
      textAt(first - 1) === "is" ||
      (textAt(first - 1) === "." && textAt(first - 2) === "is")
    );
  };
  // The last token of what stands between the `if`, `while` or `match` at `at` and its body. A pattern such as
  // `.Quota { reset }` belongs to it, and then the condition goes on or its body follows.
  const endOfHeader = (at: number) => {
    let here = at;
    while (here + 1 < tokens.length && textAt(here + 1) !== "=>") {
      const close = pairs.get(here + 1);
      if (close !== undefined && close <= here) break;
      if (
        textAt(here + 1) === "{" &&
        endsValue(here) &&
        !(
          close !== undefined &&
          followsIs(here) &&
          /^(?:\{|&&|\|\||=>)$/.test(textAt(close + 1))
        )
      ) {
        break;
      }
      here = endOfBranches(here + 1) ?? close ?? here + 1;
    }
    return here;
  };
  // The last token of the `if` or `match` at `at` with all its branches, or none when another token stands there.
  const endOfBranches = (at: number): number | undefined => {
    const text = textAt(at);
    if ((text !== "if" && text !== "match") || textAt(at - 1) === ".") {
      return undefined;
    }
    const body = endOfHeader(at) + 1;
    const end = pairs.get(body);
    if (end === undefined || end < body) return undefined;
    if (textAt(end + 1) !== "else") return end;
    return endOfBranches(end + 2) ?? pairs.get(end + 2);
  };
  // The last token of what a `!` at `at` turns round.
  const endOfNegated = (at: number) => {
    let here = at + 1;
    while (textAt(here) === "!") here += 1;
    here = endOfBranches(here) ?? pairs.get(here) ?? here;
    for (;;) {
      const next = textAt(here + 1);
      if (next === ".") here += 2;
      else if (
        ((next === "(" || next === "[") &&
          tokens[here + 1]?.opensLine !== true) ||
        isClosure(here + 1)
      ) {
        here = pairs.get(here + 1) ?? here + 1;
      } else if (next === "?") here += 1;
      else return here;
    }
  };
  // Whether an `is` in these tokens gives a part of the value a name, as in `x is .Some(v)`. The name holds only where the
  // whole condition does, so Blood refuses the condition the other way round.
  const names = (from: number, to: number) => {
    for (let at = from; at <= to; at += 1) {
      const end = pairs.get(at);
      if (end !== undefined && end > at) {
        // A name from inside a call or a closure ends there. Only plain parentheses pass it on.
        const before = textAt(at - 1);
        const isGroup =
          textAt(at) === "(" &&
          (ENDS.has(before) || !/^[\p{L}\p{N}_)\]?]/u.test(before));
        if (!isGroup) at = end;
        continue;
      }
      if (textAt(at) !== "is" || textAt(at - 1) === ".") continue;
      for (let here = at + 1; here <= to; here += 1) {
        if (LOGIC.has(textAt(here))) break;
        const close = pairs.get(here);
        if (close === undefined || close < here) continue;
        for (let inner = here + 1; inner < close; inner += 1) {
          const word = textAt(inner);
          if (
            WORD.test(word) &&
            !["_", "true", "false"].includes(word) &&
            textAt(inner - 1) !== "."
          ) {
            return true;
          }
        }
        here = close;
      }
    }
    return false;
  };
  const atTop = (from: number, to: number) => {
    const found: Array<string> = [];
    for (let at = from; at <= to; at += 1) {
      found.push(textAt(at));
      const close = pairs.get(at);
      if (close !== undefined && close > at) at = close;
    }
    return found;
  };

  const starts = [0];
  for (const { index } of source.matchAll(/\n/g)) starts.push(index + 1);
  const lineAt = (offset: number) =>
    starts.findLastIndex((start) => start <= offset) + 1;
  const found: Array<Generated> = [];
  // The last token of the newest `if` in a pattern of `match`. Blood allows only code without effects there, so no mark.
  let endOfGuard = -1;
  const add = (
    kind: Kind,
    at: number,
    change: { readonly start: number; readonly end: number; text: string },
    says: string,
    // The tokens of a `bool` that the code works out whenever it gets to the error.
    probe: readonly [from: number, to: number],
  ) => {
    const offset = tokens[at]?.start ?? 0;
    const line = lineAt(offset);
    if (!lines.has(line)) return;
    const lineStart = starts[line - 1] ?? 0;
    const lineText = source.slice(lineStart, starts[line] ?? source.length);
    found.push({
      file,
      line,
      kind,
      ...change,
      says,
      key: [file, kind, lineText.trim(), offset - lineStart, change.text].join(
        "\0",
      ),
      probe:
        at <= endOfGuard
          ? undefined
          : {
              start: tokens[probe[0]]?.start ?? 0,
              end: tokens[probe[1]]?.end ?? 0,
            },
    });
  };

  const swap = (at: number, token: Token) => {
    const isEquality = EQUALITY.has(token.text);
    const stops = isEquality
      ? LOGIC
      : new Set(token.text === "&&" ? ["||"] : []);
    const from = startOfLeft(at, stops);
    // Without a value before it, `||` starts a closure.
    if (from === at) return;
    if (!isEquality && names(from, at - 1)) return;
    // With `||` in its place, the body would miss a name that a later part of the `&&` gives.
    if (token.text === "&&" && names(at + 1, endOfRight(at, new Set(["||"])))) {
      return;
    }
    const to = endOfRight(at, new Set([...stops, ...LOGIC]));
    const text = SWAPS[token.text] ?? "";
    const { start, end } = token;
    const sides = [code(from, at - 1), code(at + 1, to)] as const;
    add(
      isEquality ? "equality" : "logic",
      at,
      { start, end, text },
      `\`${around(sides[0], token.text, sides[1])}\` became \`${around(sides[0], text, sides[1])}\``,
      // The operand before `==` can be a borrowed value, which no block can give back. The comparison itself is a `bool`.
      [from, isEquality ? to : at - 1],
    );
  };

  const condition = (from: number, to: number) => {
    const top = atTop(from, to);
    const isJoined = top.some((text) => LOGIC.has(text));
    // Another error turns these round.
    const isFlipped =
      (!isJoined && top.some((text) => EQUALITY.has(text))) ||
      (textAt(from) === "!" && endOfNegated(from) === to) ||
      (from === to && ["true", "false"].includes(textAt(from)));
    if (to < from || isFlipped || names(from, to)) return;
    const planted = `!(${code(from, to)})`;
    add(
      "condition",
      from,
      {
        start: tokens[from]?.start ?? 0,
        end: tokens[to]?.end ?? 0,
        text: planted,
      },
      became(code(from, to), planted),
      [from, to],
    );
  };

  for (let at = 0; at < tokens.length; at += 1) {
    const token = tokens[at];
    if (token === undefined) break;
    const { text } = token;
    const isKeyword = textAt(at - 1) !== ".";
    if (text === "test" && token.opensLine && /^r?"/.test(textAt(at + 1))) {
      // A test can stand beside the code. An error in it says nothing.
      while (at < tokens.length && textAt(at) !== "{") {
        at = Math.max(at, pairs.get(at) ?? at) + 1;
      }
      at = pairs.get(at) ?? at;
    } else if (text === "while" && isKeyword) {
      // An error in the condition of a loop could keep it running until the time limit.
      at = endOfHeader(at);
    } else if (text === "if" && isKeyword) {
      const to = endOfFilter(at) ?? endOfHeader(at);
      if (textAt(to + 1) === "=>") endOfGuard = to;
      condition(at + 1, to);
    } else if (text === "match" && isKeyword) {
      matchBodies.add(endOfHeader(at) + 1);
    } else if (text in SWAPS) {
      swap(at, token);
    } else if (text === "!") {
      const to = endOfNegated(at);
      if (names(at, to)) continue;
      add(
        "negation",
        at,
        { start: token.start, end: token.end, text: "" },
        became(code(at, to), code(at + 1, to)),
        [at, to],
      );
    }
  }
  return Result.succeed(found);
};

const MARK = "planted-error:";
// The sources with a mark at each error. A test that gets to one prints the error's place in the list.
export const markedSources = (
  sources: ReadonlyMap<string, string>,
  errors: ReadonlyArray<Generated>,
) => {
  const marked = new Map<string, string>();
  for (const [file, source] of sources) {
    const edits = errors.flatMap(({ file: of, probe }, at) =>
      of === file && probe !== undefined
        ? [
            {
              at: probe.start,
              size: probe.end - probe.start,
              text: `({ dbg("${MARK}${String(at)};")\n`,
            },
            { at: probe.end, size: probe.start - probe.end, text: " })" },
          ]
        : [],
    );
    if (edits.length === 0) continue;
    // One mark can stand in another. What ends at a place comes before what starts there, and the larger one stays outside.
    edits.sort(
      (a, b) =>
        a.at - b.at || Math.sign(a.size) - Math.sign(b.size) || b.size - a.size,
    );
    let text = "";
    let from = 0;
    for (const edit of edits) {
      text += source.slice(from, edit.at) + edit.text;
      from = edit.at;
    }
    marked.set(file, text + source.slice(from));
  }
  return marked;
};
export const marksIn = (output: string) =>
  new Set(
    [...output.matchAll(/planted-error:(\d+);/g)].map(([, at]) => Number(at)),
  );

// The file that describes what Blood loads for a file of code: the workspace that has its package as a member, or else that
// package. None when the file belongs to no package under ROOT.
export const bloodManifest = Effect.fnUntraced(function* (
  root: string,
  file: string,
) {
  let own: string | undefined;
  for (
    let folder = path.dirname(file);
    isUnder(folder, root);
    folder = path.dirname(folder)
  ) {
    if (own === undefined && isFile(path.join(folder, "package.blood"))) {
      own = folder;
    }
    if (own !== undefined) {
      const workspace = path.join(folder, "workspace.blood");
      const member = path.relative(folder, own).split(path.sep).join("/");
      const members = yield* Effect.option(
        Effect.try({
          try: () => fs.readFileSync(workspace, "utf8"),
          catch: () => new Unreadable({ message: `${workspace} is no file` }),
        }),
      );
      if (
        Option.exists(members, (text) => text.includes(`"${member || "."}"`))
      ) {
        return workspace;
      }
    }
    if (folder === path.dirname(folder)) break;
  }
  return own && path.join(own, "package.blood");
});
