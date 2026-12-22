/*
 * mathGrammar.test.ts
 *
 * Copyright (C) 2026 by Posit Software, PBC
 */

import * as assert from "assert";
import * as fs from "fs";
import { createRequire } from "module";
import * as path from "path";
import { loadWASM, OnigScanner, OnigString } from "vscode-oniguruma";
import { IGrammar, INITIAL, parseRawGrammar, Registry } from "vscode-textmate";

import { EXTENSION_ROOT_DIR } from "./test-utils";

const kScopeName = "text.html.quarto";
const kGrammarPath = path.join(EXTENSION_ROOT_DIR, "syntaxes", "quarto.tmLanguage");

// A stand-in for VS Code's built-in markdown-math grammar, which the math rules
// include. It adds no scopes, but it has to resolve: vscode-textmate drops a
// begin/end rule, such as math_block, if none of its patterns do.
const kMathScopeName = "text.html.markdown.math";
const kMathGrammar = JSON.stringify({
  scopeName: kMathScopeName,
  patterns: [],
  repository: { math: { patterns: [{ match: "\\\\[a-zA-Z]+" }] } },
});

const kInlineScope = "markup.math.inline.quarto";
const kDisplayScope = "markup.math.block.quarto";
const kBeginScope = "keyword.control.import.math.begin.quarto";
const kEndScope = "keyword.control.import.math.end.quarto";
const kContentScope = "meta.embedded.math.quarto";
const kEscapeScope = "constant.character.escape.quarto";

interface Token {
  text: string;
  scopes: string[];
}

/** `$x$` is `["inline", "$", "x", "$"]`: the kind, then the text in each scope. */
type MathSpan = [kind: "inline" | "display", begin: string, content: string, end: string];

async function loadQuartoGrammar(): Promise<IGrammar> {
  const wasm = fs.readFileSync(
    createRequire(__filename).resolve("vscode-oniguruma/release/onig.wasm")
  );
  await loadWASM(wasm);

  const registry = new Registry({
    onigLib: Promise.resolve({
      createOnigScanner: (patterns) => new OnigScanner(patterns),
      createOnigString: (s) => new OnigString(s),
    }),
    // Other embedded grammars (cell languages) aren't loaded. The scopes tested
    // here all come from the Quarto grammar.
    loadGrammar: async (scopeName) => {
      switch (scopeName) {
        case kScopeName:
          return parseRawGrammar(fs.readFileSync(kGrammarPath, "utf8"), kGrammarPath);
        case kMathScopeName:
          return parseRawGrammar(kMathGrammar, "math.json");
        default:
          return null;
      }
    },
  });

  const grammar = await registry.loadGrammar(kScopeName);
  assert.ok(grammar, `Could not load ${kGrammarPath}`);
  return grammar;
}

function tokenize(grammar: IGrammar, source: string): Token[] {
  let ruleStack = INITIAL;
  return source.split("\n").flatMap((line) => {
    const result = grammar.tokenizeLine(line, ruleStack);
    ruleStack = result.ruleStack;
    return result.tokens.map(({ startIndex, endIndex, scopes }) => ({
      text: line.slice(startIndex, endIndex),
      scopes,
    }));
  });
}

/** The math in `source`. Fails if a token in a math scope has no role in it. */
function mathSpans(grammar: IGrammar, source: string): MathSpan[] {
  const spans: MathSpan[] = [];
  let open = false;
  for (const { text, scopes } of tokenize(grammar, source)) {
    const inline = scopes.includes(kInlineScope);
    if (!inline && !scopes.includes(kDisplayScope)) {
      assert.ok(!open, `Math isn't closed before ${JSON.stringify(text)}`);
      continue;
    }
    if (scopes.includes(kBeginScope)) {
      assert.ok(!open, `Math opens twice at ${JSON.stringify(text)}`);
      spans.push([inline ? "inline" : "display", text, "", ""]);
      open = true;
      continue;
    }
    assert.ok(open, `Math has no opening delimiter at ${JSON.stringify(text)}`);
    const span = spans[spans.length - 1];
    if (scopes.includes(kEndScope)) {
      span[3] = text;
      open = false;
    } else {
      assert.ok(
        scopes.includes(kContentScope),
        `Math content ${JSON.stringify(text)} isn't in ${kContentScope}`
      );
      span[2] += text;
    }
  }
  assert.ok(!open, "Math isn't closed at the end of the source");
  return spans;
}

const inline = (content: string): MathSpan => ["inline", "$", content, "$"];
const display = (content: string): MathSpan => ["display", "$$", content, "$$"];

// What Pandoc's tex_math_dollars extension reads as math in each source. To
// support another case, add it here.
const cases: Array<[description: string, source: string, expected: MathSpan[]]> = [
  // Opening and closing `$`
  ["inline math", "$x$", [inline("x")]],
  ["inline math in a paragraph", "a $x$ and $y$ b", [inline("x"), inline("y")]],
  ["math directly after a letter (#575)", "H$\\rho$", [inline("\\rho")]],
  ["math directly before a letter", "$x$y", [inline("x")]],
  ["whitespace inside math", "$a + b$", [inline("a + b")]],
  ["no math when whitespace follows the opening $", "$ x$", []],
  ["no math when whitespace precedes the closing $", "$x $", []],
  ["no math when a digit follows the closing $", "$x$1", []],
  ["no math in prices", "$5 and $10", []],

  // Escapes
  ["an escaped $ doesn't open math", "\\$x$", []],
  ["an escaped $ doesn't close math", "$a\\$b$", [inline("a\\$b")]],
  ["a $ after an escaped backslash opens math", "\\\\$x$", [inline("x")]],

  // {...} groups
  ["a $ in a group doesn't close math", "$\\text{if $x$}$", [inline("\\text{if $x$}")]],
  ["a $ in a nested group doesn't close math", "$\\a{b{$c$}}$", [inline("\\a{b{$c$}}")]],
  ["no math when a group isn't closed", "$\\text{x$", []],

  // `$$` that opens and closes on one line
  ["display math on one line (#703)", "$$x$$", [display("x")]],
  ["display math in a paragraph", "a $$x$$ b", [display("x")]],
  ["display math with a label", "$$x$$ {#eq-label}", [display("x")]],
  ["whitespace inside $$", "$$ x $$", [display(" x ")]],
  ["a $$ in a group doesn't close display math", "$$\\text{$$x$$}$$", [display("\\text{$$x$$}")]],
  ["inline and display math on one line", "$x$ $$y$$ $z$", [inline("x"), display("y"), inline("z")]],
  ["no math in an empty $$$$", "$$$$", []],

  // `$$` on lines of their own
  ["display math on several lines", "$$\nx\n$$", [display("x")]],
  ["inline math after display math", "$$\nx\n$$\n\n$y$", [display("x"), inline("y")]],
];

suite("Math grammar", function () {
  let grammar: IGrammar;

  suiteSetup(async function () {
    grammar = await loadQuartoGrammar();
  });

  for (const [description, source, expected] of cases) {
    test(`${description}: ${JSON.stringify(source)}`, function () {
      assert.deepStrictEqual(mathSpans(grammar, source), expected);
    });
  }

  test("an escaped $ is scoped as an escape", function () {
    const token = tokenize(grammar, "\\$x$").find(({ text }) => text === "\\$");
    assert.ok(token?.scopes.includes(kEscapeScope));
  });
});
