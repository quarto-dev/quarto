/*
 * section-ranges.test.ts
 *
 * Copyright (C) 2026 by Posit Software, PBC
 *
 * The heading in a callout, theorem or proof is the title of that block, so it
 * isn't in the outline and doesn't end the section that the block is in.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { CancellationToken } from "vscode-languageserver";
import { SelectionRange } from "vscode-languageserver-types";

import { memoryLanguageService, qmd } from "./workspace";

// sections with a code cell, a div that has a heading, and text after the div
function sections(attr: string, heading = "## Title") {
  return qmd("sections.qmd", [
    "## One",        // 0
    "",
    "### Two",       // 2
    "",
    "```{r}",        // 4
    "1",
    "```",
    "",
    `::: ${attr}`,   // 8
    heading,
    "",
    "text",          // 11
    ":::",
    "",
    "#### Three",    // 14
    "",
    "text",          // 16
    "",
    "### Four",      // 18
    "",
    "text",          // 20
  ]);
}

// the last line that the heading at each line folds up to
async function headingFolds(doc: ReturnType<typeof qmd>) {
  const folds = await memoryLanguageService([doc]).getFoldingRanges(doc, CancellationToken.None);
  const lines = doc.getText().split("\n");
  return Object.fromEntries(folds
    .filter(fold => lines[fold.startLine].startsWith("#"))
    .map(fold => [fold.startLine, fold.endLine]));
}

for (const attr of ["{#thm-line}", "{.callout-note}", "{.proof}"]) {
  for (const heading of ["## Title", "### Title"]) {
    test(`folds sections past a ${attr} div with the heading ${heading}`, async () => {
      assert.deepEqual(await headingFolds(sections(attr, heading)), { 0: 20, 2: 16, 14: 16, 18: 20 });
    });
  }
}

test("a heading in another div still ends the section before it", async () => {
  const folds = await headingFolds(sections("{.other}"));
  assert.deepEqual([folds[0], folds[2]], [8, 8]);
});

test("expands the selection from a theorem after a code cell to the sections it is in", async () => {
  const doc = sections("{#thm-line}");
  const [selection] = await memoryLanguageService([doc])
    .getSelectionRanges(doc, [{ line: 11, character: 0 }], CancellationToken.None) ?? [];
  const lines: string[] = [];
  for (let step: SelectionRange | undefined = selection; step; step = step.parent) {
    lines.push(`${step.range.start.line}-${step.range.end.line}`);
  }
  // up to the first heading in the section, then each section without and with
  // its heading
  assert.deepEqual(lines.slice(-5), ["3-13", "3-17", "2-17", "1-20", "0-20"]);
});
