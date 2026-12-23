/*
 * block-ranges.test.ts
 *
 * Copyright (C) 2026 by Posit Software, PBC
 *
 * Folding, expanding the selection and finding links around code and math
 * blocks doesn't depend on whether a blank line follows the block.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { CancellationToken } from "vscode-languageserver";
import { SelectionRange } from "vscode-languageserver-types";

import { rangeContains } from "quarto-core";

import { memoryLanguageService, qmd } from "./workspace";

const followedBy = {
  "a blank line": ["", "text", ""],
  "text": ["text", ""],
};

// the lines of each range of more than one line, from the innermost one out
function selectedLines(selection: SelectionRange | undefined): string[] {
  if (!selection) {
    return [];
  }
  const { start, end } = selection.range;
  return [...(end.line > start.line ? [`${start.line}-${end.line}`] : []), ...selectedLines(selection.parent)];
}

// a service caches the links of a document by its name, so each call has its own
async function linkLines(...lines: string[]) {
  const doc = qmd("links.qmd", lines);
  const links = await memoryLanguageService([doc]).getDocumentLinks(doc, CancellationToken.None);
  return links.map(link => link.range.start.line);
}

for (const [next, after] of Object.entries(followedBy)) {
  const cell = qmd("cell.qmd", ["```{r}", "a", "b", "c", "```", ...after]);
  const math = qmd("math.qmd", ["$$", "a", "b", "$$", ...after]);
  const raw = qmd("raw.qmd", ["```{=html}", "a", "b", "```", ...after]);
  const service = memoryLanguageService([cell, math, raw]);

  test(`folds blocks followed by ${next} up to their last line`, async () => {
    const folds = async (doc: typeof cell) =>
      (await service.getFoldingRanges(doc, CancellationToken.None)).map(fold => [fold.startLine, fold.endLine]);
    assert.deepEqual(await folds(cell), [[0, 4]]);
    assert.deepEqual(await folds(math), [[0, 3]]);
    assert.deepEqual(await folds(raw), [[0, 3]]);
  });

  test(`expands the selection to whole blocks followed by ${next}`, async () => {
    const expand = async (doc: typeof cell, line: number) =>
      selectedLines((await service.getSelectionRanges(doc, [{ line, character: 0 }], CancellationToken.None))?.[0]);
    // the code, then the cell
    assert.deepEqual(await expand(cell, 2), ["1-3", "0-4"]);
    // on a fence, the cell
    assert.deepEqual(await expand(cell, 0), ["0-4"]);
    assert.deepEqual(await expand(cell, 4), ["0-4"]);
    assert.deepEqual(await expand(math, 1), ["0-3"]);
    assert.deepEqual(await expand(raw, 1), ["0-3"]);
  });

  test(`finds no links in blocks followed by ${next}`, async () => {
    assert.deepEqual(await linkLines("$$f[x](y)$$", ...after), []);
    assert.deepEqual(await linkLines("    code", "    [a](b.qmd)", ...after), []);
    assert.deepEqual(await linkLines("```{r}", "[a](b.qmd)", "```", ...after), []);
  });

  test(`folds and selects front matter followed by ${next}`, async () => {
    const doc = qmd("front-matter.qmd", ["---", "title: x", "---", ...after]);
    const service = memoryLanguageService([doc]);
    const folds = await service.getFoldingRanges(doc, CancellationToken.None);
    assert.deepEqual(folds.map(fold => [fold.startLine, fold.endLine]), [[0, 2]]);
    const expand = async (line: number) =>
      selectedLines((await service.getSelectionRanges(doc, [{ line, character: 0 }], CancellationToken.None))?.[0]);
    assert.deepEqual(await expand(1), ["0-2"]);
    assert.deepEqual(await expand(3), []);
  });
}

test("finds links in text directly after a block", async () => {
  assert.deepEqual(await linkLines("```{r}", "1", "```", "[a](b.qmd)", ""), [3]);
});

test("finds no links on the last line of an unclosed raw block", async () => {
  assert.deepEqual(await linkLines("```{=html}", "[a](b.qmd)"), []);
});

for (const [next, after] of Object.entries({ "a blank line": [""], "nothing": [] })) {
  test(`expands the selection from a cell with ${next} before the next heading`, async () => {
    const doc = qmd("headings.qmd", ["## One", "", "```{r}", "a", "```", ...after, "## Two", ""]);
    const lines = selectedLines(
      (await memoryLanguageService([doc]).getSelectionRanges(doc, [{ line: 3, character: 0 }], CancellationToken.None))?.[0]);
    const end = 4 + after.length;
    // the cell, the content of the section, then the section
    assert.deepEqual(lines, ["2-4", `1-${end}`, `0-${end}`]);
  });
}

test("each step of expanding the selection contains the one before", async () => {
  const cell = ["```{r}", "a", "b", "c", "```"];
  const unclosed = cell.slice(0, -1);
  const indent = (lines: string[], by: string) => lines.map(line => by + line);
  for (const lines of [
    ["# One", "", ...cell, "# Two"],
    ["- item", "", ...indent(cell, "  "), "", "text"],
    ["- item", "", "  - nested", "", ...indent(cell, "    "), "", "", "text"],
    ["- item", "", ...indent(unclosed, "  "), "", "text"],
    ["> text", ">", ...indent(cell, "> "), "", "text"],
    ["::: {.x}", "## In div", "", ...cell, ":::", ""],
  ]) {
    const doc = qmd("nested.qmd", lines);
    const service = memoryLanguageService([doc]);
    for (let line = 0; line < lines.length; line++) {
      const [selection] = await service.getSelectionRanges(doc, [{ line, character: 0 }], CancellationToken.None) ?? [];
      for (let step = selection; step?.parent; step = step.parent) {
        // VS Code rejects the selection otherwise
        assert.ok(rangeContains(step.parent.range, step.range), `line ${line} of ${JSON.stringify(lines)}`);
      }
    }
  }
});

test("expands the selection from a cell in a list to the list", async () => {
  const doc = qmd("list.qmd", ["- item", "", "  ```{r}", "  a", "  ```", "", "", "text"]);
  const [selection] = await memoryLanguageService([doc])
    .getSelectionRanges(doc, [{ line: 3, character: 0 }], CancellationToken.None) ?? [];
  assert.deepEqual(selectedLines(selection), ["2-4", "0-4"]);
});

test("expands the selection to the section when a list goes on past it", async () => {
  const doc = qmd("crossing.qmd", ["# One", "- a", "", "  # Two", "", "text"]);
  const [selection] = await memoryLanguageService([doc])
    .getSelectionRanges(doc, [{ line: 1, character: 0 }], CancellationToken.None) ?? [];
  assert.deepEqual(selectedLines(selection), ["1-2", "0-2"]);
});

test("expands the selection from an unclosed cell in a list to the section", async () => {
  const doc = qmd("unclosed.qmd", ["# One", "", "- a", "", "  ```{r}", "  1", "", "", "text"]);
  const [selection] = await memoryLanguageService([doc])
    .getSelectionRanges(doc, [{ line: 5, character: 0 }], CancellationToken.None) ?? [];
  // the cell has the blank lines after it, unlike the list
  assert.deepEqual(selectedLines(selection), ["5-6", "4-7", "1-8", "0-8"]);
});
