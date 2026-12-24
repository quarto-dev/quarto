/*
 * block-ranges.test.ts
 *
 * Copyright (C) 2026 by Posit Software, PBC
 *
 * Blocks end on their own last line, whatever comes after them.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { languageBlockAtLine, markdownitParser } from "../src";

function parse(markdown: string) {
  const doc = { uri: "file:///ranges.qmd", version: 1, getText: () => markdown };
  return markdownitParser()(doc as never);
}

function ranges(markdown: string, ...types: string[]) {
  return parse(markdown)
    .filter(token => types.includes(token.type))
    .map(({ range: { start, end } }) => `${start.line}:${start.character}-${end.line}:${end.character}`);
}

const codeRanges = (markdown: string) => ranges(markdown, "CodeBlock");

for (const [type, lines, range] of [
  ["FrontMatter", ["---", "title: x", "---"], "0:0-2:3"],
  ["CodeBlock", ["```{r}", "1 + 1", "```"], "0:0-2:3"],
  ["CodeBlock", ["```{r}", "```"], "0:0-1:3"],
  ["CodeBlock", ["~~~r", "1 + 1", "~~~"], "0:0-2:3"],
  ["CodeBlock", ["```", "1 + 1", "```"], "0:0-2:3"],
  ["CodeBlock", ["    1 + 1", "    2 + 2"], "0:0-1:9"],
  ["RawBlock", ["```{=html}", "<br>", "```"], "0:0-2:3"],
  ["Math", ["$$", "x", "$$ {#eq-x}"], "0:0-2:10"],
  ["Math", ["$$x$$"], "0:0-0:5"],
  ["Header", ["# Heading"], "0:0-0:9"],
  ["BulletList", ["- a", "- b"], "0:0-1:3"],
  ["OrderedList", ["1. a", "2. b"], "0:0-1:4"],
] as const) {
  test(`${type} ${JSON.stringify(lines.join("\n"))} ends on its last line`, () => {
    for (const after of [["", "text"], ["", "", "", "text"], ["  ", "text"], ["## Next"], [":::"], [""]]) {
      const markdown = [...lines, ...after, ""].join("\n");
      assert.equal(ranges(markdown, type)[0], range, JSON.stringify(markdown));
    }
  });
}

test("front matter without a line break after it ends on its last line", () => {
  assert.deepEqual(ranges("---\ntitle: x\n---", "FrontMatter"), ["0:0-2:3"]);
});

test("a list contains a last line that only looks blank", () => {
  // markdown-it doesn't count a no-break space as blank
  assert.deepEqual(ranges("- a\n  \u00a0\n\ntext\n", "BulletList", "Para"), ["0:0-1:3", "0:0-1:3", "3:0-3:4"]);
});

test("blocks in text with old Mac line breaks end on their last line", () => {
  assert.deepEqual(ranges("---\rtitle: x\r---\r- a\r\r```{r}\r1 + 1\r```\rtext", "FrontMatter", "BulletList", "CodeBlock"),
    ["0:0-2:3", "3:0-3:3", "5:0-7:3"]);
});

test("a paragraph right before a code cell ends on its last line", () => {
  assert.deepEqual(ranges("a\nb\n```{r}\n1\n```\n", "Para"), ["0:0-1:1"]);
});

test("a code cell right before another one ends on its closing fence", () => {
  const cell = ["```{r}", "1 + 1", "```"];
  assert.deepEqual(codeRanges([...cell, ...cell, ""].join("\n")), ["0:0-2:3", "3:0-5:3"]);
});

test("code cells in containers end on their closing fence", () => {
  assert.deepEqual(codeRanges("> ```{r}\n> 1 + 1\n> ```\n> text\n"), ["0:0-2:5"]);
  assert.deepEqual(codeRanges("- item\n\n  ```{r}\n  1 + 1\n  ```\n  text\n"), ["2:0-4:5"]);
});

test("a code cell without a closing fence ends on the last line of code", () => {
  assert.deepEqual(codeRanges("```{r}\n1 + 1\n2 + 2\n"), ["0:0-2:5"]);
});

test("the closing fence is not in the code of a cell followed by text", () => {
  const tokens = parse("```{r}\n1 + 1\n```\ntext\n");
  const linesInCell = (includeFence: boolean) =>
    [0, 1, 2, 3].filter(line => languageBlockAtLine(tokens, line, includeFence));
  assert.deepEqual(linesInCell(false), [1]);
  assert.deepEqual(linesInCell(true), [0, 1, 2]);
});
