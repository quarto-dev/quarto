/*
 * cursor.test.ts
 *
 * Copyright (C) 2026 by Posit Software, PBC
 */

import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { Position, Range } from "vscode-languageserver-types";

import { Document } from "../src/document";
import { isContentPosition, mathRange } from "../src/markdown/cursor";
import { markdownitParser } from "../src/markdown/parsers/markdownit";

function document(text: string): Document {
  return {
    uri: "file:///math.qmd",
    languageId: "quarto",
    version: 1,
    lineCount: 1,
    getText: () => text,
    positionAt: (offset) => Position.create(0, offset),
  };
}

for (const [text, character] of [
  ["Before $$x$$ after", 0],
  ["Before $$x$$ after", 16],
  ["Before $$x$$ and $$y$$ after", 14],
  ["Before $$x$$ and $$y$$ after", 26],
] as const) {
  test(`returns no math at character ${character} in ${JSON.stringify(text)}`, () => {
    assert.equal(
      runInNewContext(
        "mathRange(parser, doc, position)",
        { mathRange, parser: markdownitParser(), doc: document(text), position: Position.create(0, character) },
        { timeout: 1000 }
      ),
      null
    );
  });
}

test("strips double-dollar delimiters from single-line display math", () => {
  const parser = markdownitParser();
  const text = "$$ y + 0.900 = 9.638 x^{-1.394} $$";
  const doc = document(text);
  for (const character of [0, 10, text.length - 1]) {
    assert.deepEqual(
      runInNewContext(
        "mathRange(parser, doc, position)",
        { mathRange, parser, doc, position: Position.create(0, character) },
        { timeout: 1000 }
      ),
      {
        math: " y + 0.900 = 9.638 x^{-1.394} ",
        range: Range.create(0, 0, 0, text.length),
      }
    );
  }
});

test("finds inline math", () => {
  const parser = markdownitParser();
  const doc = document("$y = mx + q$");
  assert.deepEqual(
    runInNewContext(
      "mathRange(parser, doc, position)",
      { mathRange, parser, doc, position: Position.create(0, 3) },
      { timeout: 1000 }
    ),
    { math: "y = mx + q", range: Range.create(0, 0, 0, 12) }
  );
});

test("finds later display math and resets the search for repeated requests", () => {
  const parser = markdownitParser();
  const doc = document("Before $$x$$ and $$y$$ after");
  for (const character of [22, 12, 22, 12]) {
    assert.deepEqual(
      runInNewContext(
        "mathRange(parser, doc, position)",
        { mathRange, parser, doc, position: Position.create(0, character) },
        { timeout: 1000 }
      ),
      character === 22
        ? { math: "y", range: Range.create(0, 17, 0, 22) }
        : { math: "x", range: Range.create(0, 7, 0, 12) }
    );
  }
});

for (const [next, after] of [["a blank line", ["", "text"]], ["text", ["text"]]] as const) {
  test(`finds display math followed by ${next} on each of its lines`, () => {
    const mathOnLines = (...lines: string[]) => {
      const doc = {
        ...document(lines.join("\n")),
        getText: (range?: Range) => range ? lines[range.start.line] : lines.join("\n"),
      };
      return lines.map((_, line) => mathRange(markdownitParser(), doc, Position.create(line, 0))?.math);
    };
    const none = after.map(() => undefined);
    assert.deepEqual(mathOnLines("$$", "x", "$$", ...after), ["\nx\n", "\nx\n", "\nx\n", ...none]);
    assert.deepEqual(mathOnLines("$$x$$", ...after), ["x", ...none]);
  });

  test(`finds no content in code followed by ${next}, up to the closing fence`, () => {
    for (const fence of ["```{r}", "```{=html}"]) {
      const doc = document([fence, "x", "```", ...after].join("\n"));
      const content = [0, 1, 2, 3].map(line => isContentPosition(markdownitParser(), doc, Position.create(line, 0)));
      assert.deepEqual(content, [false, false, false, true], fence);
    }
  });
}
