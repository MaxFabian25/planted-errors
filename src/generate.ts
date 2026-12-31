import { parse } from "@babel/parser";
import type * as Ast from "@babel/types";
import { errorsInBlood, isBlood, isBloodCode } from "./blood.ts";

// One error that the tool chose itself: `text` takes the place of the source between `start` and `end`.
export const KINDS = [
  "arithmetic",
  "boundary",
  "condition",
  "equality",
  "fallback",
  "literal",
  "logic",
  "loop",
  "negation",
  "return",
  "statement",
] as const;
export type Kind = (typeof KINDS)[number];

interface Span {
  readonly start: number;
  readonly end: number;
}

export interface Generated {
  readonly file: string;
  readonly line: number;
  // Such as `condition` or `return`.
  readonly kind: Kind;
  readonly start: number;
  readonly end: number;
  readonly text: string;
  // What a reader sees, such as "`a < b` became `a <= b`".
  readonly says: string;
  // Stays the same when lines above are added or removed, so that a later run picks the same errors.
  readonly key: string;
  // For Blood, a value that the code works out when it gets to the error. None where Blood allows no mark.
  readonly probe?: Span | undefined;
}

const SCRIPT = /\.[cm]?[jt]sx?$/;
const DECLARATIONS = /\.d\.[cm]?ts$/;
export const isScript = (file: string) =>
  SCRIPT.test(file) && !DECLARATIONS.test(file);
// Whether the tool can read a file's code.
export const isReadable = (file: string) => isScript(file) || isBloodCode(file);

const SWAPS: Readonly<Record<string, string>> = {
  "===": "!==",
  "!==": "===",
  "==": "!=",
  "!=": "==",
  "<": "<=",
  "<=": "<",
  ">": ">=",
  ">=": ">",
  "+": "-",
  "-": "+",
  "*": "/",
  "/": "*",
  "%": "*",
  "&&": "||",
  "||": "&&",
};
const EQUALITY = new Set(["===", "!==", "==", "!="]);
const kindOf = (operator: string): Kind =>
  EQUALITY.has(operator)
    ? "equality"
    : /^[<>]/.test(operator)
      ? "boundary"
      : operator === "&&" || operator === "||"
        ? "logic"
        : "arithmetic";

const LONGEST = 70;
const clip = (code: string) => {
  const line = code.replace(/\s+/g, " ").trim();
  return line.length > LONGEST ? `${line.slice(0, LONGEST)}…` : line;
};

const isNode = (value: unknown): value is Ast.Node =>
  typeof value === "object" &&
  value !== null &&
  "type" in value &&
  typeof value.type === "string";

// TypeScript's own nodes that hold code which runs. All the others are types, or enums, whose values Bun works out.
const RUNS = new Set([
  "TSAsExpression",
  "TSExportAssignment",
  "TSInstantiationExpression",
  "TSModuleBlock",
  "TSModuleDeclaration",
  "TSNonNullExpression",
  "TSParameterProperty",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
]);

const childrenOf = (node: Ast.Node): ReadonlyArray<Ast.Node> =>
  Object.entries(node)
    .filter(
      ([name]) =>
        !name.endsWith("Comments") &&
        !(name === "key" && "computed" in node && !node.computed),
    )
    .flatMap(([, value]): ReadonlyArray<unknown> =>
      Array.isArray(value) ? value : [value],
    )
    .filter(isNode);

const skipped = (node: Ast.Node) =>
  (node.type.startsWith("TS") && !RUNS.has(node.type)) ||
  node.type === "ImportDeclaration" ||
  // A log line rarely has a test, and rarely needs one.
  (node.type === "CallExpression" &&
    node.callee.type === "MemberExpression" &&
    node.callee.object.type === "Identifier" &&
    node.callee.object.name === "console");

const isText = (node: Ast.Node): boolean =>
  node.type === "StringLiteral" ||
  node.type === "TemplateLiteral" ||
  (node.type === "BinaryExpression" &&
    node.operator === "+" &&
    (isText(node.left) || isText(node.right)));

// Whether leaving out the value of a return changes nothing, or no more than another error for the same place does.
const isEmptyValue = (node: Ast.Node) =>
  node.type === "NullLiteral" ||
  node.type === "BooleanLiteral" ||
  (node.type === "Identifier" && node.name === "undefined") ||
  (node.type === "UnaryExpression" && node.operator === "void");

const isFlipped = (test: Ast.Node) =>
  (test.type === "BinaryExpression" && EQUALITY.has(test.operator)) ||
  (test.type === "UnaryExpression" && test.operator === "!") ||
  test.type === "BooleanLiteral";

// The statements whose loss a test can see. Without a step such as `n += 1`, a while loop would run into the time limit.
const canGo = (expression: Ast.Expression, looping: boolean) =>
  expression.type === "AssignmentExpression" ||
  expression.type === "UpdateExpression"
    ? !looping
    : expression.type === "CallExpression"
      ? expression.callee.type !== "Super"
      : expression.type === "AwaitExpression" ||
        expression.type === "OptionalCallExpression" ||
        expression.type === "YieldExpression";

// A loop that ends only when its own code makes it end.
const mayRunForever = (node: Ast.Node) =>
  node.type === "WhileStatement" ||
  node.type === "DoWhileStatement" ||
  (node.type === "ForStatement" && !node.update);
const isFunction = (node: Ast.Node) =>
  /Function|Method$/.test(node.type) || node.type === "StaticBlock";

const plugins = (file: string) => {
  const jsx = file.endsWith("x") || /\.[cm]?js$/.test(file);
  return [
    ...(/\.[cm]?tsx?$/.test(file) ? (["typescript"] as const) : []),
    ...(jsx ? (["jsx"] as const) : []),
    "decorators" as const,
  ];
};

// Runs once per process and never fails, also when the code under test may write nowhere.
const mark = (reached: string) =>
  `globalThis.__plantedErrorReached??=(()=>{try{globalThis.process.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(reached)},"")}catch{}return 1})()`;

// The source with the error in it. Code that runs the planted place leaves a file at `reached`, when that is given.
export const plantedText = (
  source: string,
  { file, start, end, text }: Generated,
  reached?: string,
) => {
  // Blood code may write no file, so another run finds out whether a test gets there.
  if (isBlood(file)) return source.slice(0, start) + text + source.slice(end);
  const isStatement = text === "";
  const marked =
    reached === undefined
      ? isStatement
        ? ";"
        : `(${text})`
      : isStatement
        ? `${mark(reached)};`
        : `(${mark(reached)},${text})`;
  return source.slice(0, start) + marked + source.slice(end);
};

// Every error that the tool knows for the lines of a file. Throws when the file's code can't be read.
export const errorsIn = (
  file: string,
  source: string,
  lines: ReadonlySet<number>,
): ReadonlyArray<Generated> => {
  if (isBlood(file)) return errorsInBlood(file, source, lines);
  const { program } = parse(source, {
    sourceType: "unambiguous",
    allowReturnOutsideFunction: true,
    errorRecovery: true,
    plugins: plugins(file),
  });
  const starts = [0];
  for (const { index } of source.matchAll(/\n/g)) starts.push(index + 1);
  const lineAt = (offset: number) => {
    let [low, high] = [0, starts.length];
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if ((starts[middle] ?? 0) <= offset) low = middle;
      else high = middle;
    }
    return low + 1;
  };
  const found: Array<Generated> = [];
  const codeOf = (node: Ast.Node) =>
    source.slice(node.start ?? 0, node.end ?? 0);

  const add = (
    kind: Kind,
    node: Ast.Node,
    text: string,
    says: string,
    at: number | null | undefined = node.start,
  ) => {
    const start = node.start ?? 0;
    const line = lineAt(at ?? start);
    // Without a semicolon before it, a bracket at the start of a line would call what the line above ends with.
    const before = source.slice(0, start).trimEnd().at(-1) ?? ";";
    const opensLine =
      source.slice(starts[lineAt(start) - 1], start).trim() === "" &&
      !/[;{(,=:?&|[>]/.test(before);
    if (!lines.has(line) || (text !== "" && opensLine)) return;
    const lineStart = starts[line - 1] ?? 0;
    const lineText = source.slice(lineStart, starts[line] ?? source.length);
    found.push({
      file,
      line,
      kind,
      start,
      end: node.end ?? start,
      text,
      says,
      key: [file, kind, lineText.trim(), (at ?? start) - lineStart, text].join(
        "\0",
      ),
    });
  };
  const became = (from: string, to: string) =>
    `\`${clip(from)}\` became \`${clip(to)}\``;

  const operator = (node: Ast.BinaryExpression | Ast.LogicalExpression) => {
    if (node.operator === "??") {
      const left = codeOf(node.left);
      add("fallback", node, left, became(codeOf(node), left), node.left.end);
      return;
    }
    const swap = SWAPS[node.operator];
    if (swap === undefined || (node.operator === "+" && isText(node))) return;
    const at = source.indexOf(node.operator, node.left.end ?? 0);
    const planted =
      source.slice(node.start ?? 0, at) +
      swap +
      source.slice(at + node.operator.length, node.end ?? 0);
    add(
      kindOf(node.operator),
      node,
      planted,
      became(codeOf(node), planted),
      at,
    );
  };

  const condition = (test: Ast.Expression) => {
    if (isFlipped(test)) return;
    const planted = `!(${codeOf(test)})`;
    add("condition", test, planted, became(codeOf(test), planted));
  };

  const returned = (value: Ast.Node, from: string, to: string, at = value) => {
    if (!isEmptyValue(value)) {
      add("return", value, "undefined", became(from, to), at.start);
    }
  };
  const removed = (kind: Kind, node: Ast.Node) => {
    add(kind, node, "", `\`${clip(codeOf(node))}\` was removed`);
  };

  const visit = (node: Ast.Node, looping: boolean) => {
    if (skipped(node)) return;
    const code = codeOf(node);
    if (node.type === "BinaryExpression" || node.type === "LogicalExpression") {
      operator(node);
    } else if (node.type === "UnaryExpression" && node.operator === "!") {
      const planted = codeOf(node.argument);
      add("negation", node, planted, became(code, planted));
    } else if (
      node.type === "IfStatement" ||
      node.type === "ConditionalExpression"
    ) {
      condition(node.test);
    } else if (
      (node.type === "WhileStatement" || node.type === "ForStatement") &&
      node.test
    ) {
      add("loop", node.test, "false", became(codeOf(node.test), "false"));
    } else if (
      node.type === "BooleanLiteral" ||
      node.type === "NumericLiteral"
    ) {
      const planted = String(
        node.type === "BooleanLiteral" ? !node.value : node.value + 1,
      );
      add("literal", node, planted, became(code, planted));
    } else if (node.type === "ReturnStatement" && node.argument) {
      returned(node.argument, code, "return undefined", node);
    } else if (
      node.type === "ArrowFunctionExpression" &&
      node.body.type !== "BlockStatement"
    ) {
      const body = codeOf(node.body);
      // The parentheses around an object belong to the arrow.
      const shown = node.body.type === "ObjectExpression" ? `(${body})` : body;
      returned(node.body, `=> ${shown}`, "=> undefined");
    } else if (
      node.type === "ReturnStatement" ||
      node.type === "ThrowStatement" ||
      (node.type === "ExpressionStatement" &&
        !skipped(node.expression) &&
        canGo(node.expression, looping))
    ) {
      removed("statement", node);
    }
    const open = mayRunForever(node);
    const inside = open || (looping && !isFunction(node));
    for (const child of childrenOf(node)) {
      // An error in the condition of such a loop could keep it running until the time limit.
      if (open && "test" in node && child === node.test) continue;
      visit(child, inside);
    }
  };
  visit(program, false);
  return found;
};

const digest = (text: string) =>
  new Bun.CryptoHasher("sha256").update(text).digest("hex");

// The errors in the order in which the tool picks them, which is the same in each run: first one for each line, then a
// second one, with the lines in an order that their text decides.
export const inPickingOrder = (
  all: ReadonlyArray<Generated>,
): ReadonlyArray<Generated> => {
  const ordered = all
    .map((error) => ({ error, hash: digest(error.key) }))
    .sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0));
  const onLine = new Map<string, number>();
  return ordered
    .map(({ error }) => {
      const place = `${error.file}:${String(error.line)}`;
      const turn = onLine.get(place) ?? 0;
      onLine.set(place, turn + 1);
      return { error, turn };
    })
    .sort((a, b) => a.turn - b.turn)
    .map(({ error }) => error);
};

// The language that Bun reads a file as. TypeScript with JSX refuses some generic functions, so the ending matters.
export const loaderOf = (file: string) =>
  file.endsWith("x") ? "tsx" : /\.[cm]?ts$/.test(file) ? "ts" : "jsx";

const compiled = (file: string, code: string) => {
  if (isBlood(file)) return code;
  try {
    return new Bun.Transpiler({
      loader: loaderOf(file),
      minifyWhitespace: true,
      deadCodeElimination: true,
    }).transformSync(code);
  } catch {
    return undefined;
  }
};

// The first `limit` errors that change the compiled code, each in another way.
export const pick = (
  all: ReadonlyArray<Generated>,
  sources: ReadonlyMap<string, string>,
  limit: number,
): ReadonlyArray<Generated> => {
  const seen = new Set<string>();
  const picked: Array<Generated> = [];
  for (const [file, source] of sources) {
    seen.add(`${file}\0${compiled(file, source) ?? ""}`);
  }
  for (const error of inPickingOrder(all)) {
    if (picked.length >= limit) break;
    const source = sources.get(error.file) ?? "";
    const code = compiled(error.file, plantedText(source, error));
    const marked = compiled(error.file, plantedText(source, error, "reached"));
    const result = `${error.file}\0${code ?? ""}`;
    if (code === undefined || marked === undefined || seen.has(result)) {
      continue;
    }
    seen.add(result);
    picked.push(error);
  }
  return picked;
};
