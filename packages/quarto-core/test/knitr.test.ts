/*
 * knitr.test.ts
 *
 * Copyright (C) 2026 by Posit Software, PBC
 */

import assert from "node:assert/strict";
import test from "node:test";

import { TextDocument } from "vscode-languageserver-textdocument";

import { documentFrontMatter, markdownitParser, usesKnitr } from "../src";

const kRCell = "```{r}\n1 + 1\n```\n";
const kPythonCell = "```{python}\n1 + 1\n```\n";

function isKnitr(frontMatter: string[], ...body: string[]) {
  const yaml = frontMatter.length ? ["---", ...frontMatter, "---", ""] : [];
  const doc = TextDocument.create("file:///test.qmd", "quarto", 1, [...yaml, ...body].join("\n"));
  const parser = markdownitParser();
  return usesKnitr(documentFrontMatter(parser, doc), () => parser(doc));
}

for (const [name, frontMatter, body, expected] of [
  // the engine option decides, whatever the cells and the other options are
  ["engine: knitr with only Python cells", ["engine: knitr"], [kPythonCell], true],
  ["engine: knitr without cells", ["engine: knitr"], ["Text"], true],
  ["engine: knitr and a jupyter option", ["engine: knitr", "jupyter: python3"], [kPythonCell], true],
  ["engine: jupyter with R cells", ["engine: jupyter"], [kRCell], false],
  ["engine: jupyter and a knitr option", ["engine: jupyter", "knitr: true"], [kRCell], false],
  ["engine: markdown with R cells", ["engine: markdown"], [kRCell], false],
  ["engine: julia with R cells", ["engine: julia"], [kRCell], false],

  // then the knitr option, before the jupyter option
  ["a knitr option with only Python cells", ["knitr:", "  opts_chunk:", "    echo: false"], [kPythonCell], true],
  ["knitr and jupyter options", ["jupyter: python3", "knitr: true"], [kPythonCell], true],
  ["a jupyter option with R cells", ["jupyter: ir"], [kRCell], false],
  ["a jupyter kernelspec with R cells", ["jupyter:", "  kernelspec:", "    name: ir"], [kRCell], false],

  // then the cells
  ["R cells", [], [kRCell], true],
  ["R cells and unrelated front matter", ["title: Test"], [kRCell], true],
  ["an R cell after Python cells", [], [kPythonCell, kPythonCell, kRCell], true],
  ["an R cell with a label", [], ["```{r abc, echo=FALSE}\n1 + 1\n```\n"], true],
  ["only Python cells", [], [kPythonCell], false],
  ["only OJS and Mermaid cells", [], ["```{ojs}\n1\n```\n", "```{mermaid}\nflowchart LR\n```\n"], false],
  ["a block of R code that is not a cell", [], ["```r\n1 + 1\n```\n", "```{.r}\n1 + 1\n```\n"], false],
  ["an R cell shown as text", [], ["```{{r}}\n1 + 1\n```\n"], false],
  ["no cells", [], ["Text"], false],
  ["an empty document", [], [""], false],

  // front matter without options
  ["invalid front matter and R cells", ["title: [a"], [kRCell], true],
  ["front matter that is not a map, and Python cells", ["knitr"], [kPythonCell], false],
] as [string, string[], string[], boolean][]) {
  test(`${expected ? "uses" : "does not use"} knitr: ${name}`, () => {
    assert.equal(isKnitr(frontMatter, ...body), expected);
  });
}

test("parses the document only if the front matter does not choose the engine", () => {
  const parse = () => assert.fail("parsed the document");
  assert.equal(usesKnitr({ engine: "knitr" }, parse), true);
  assert.equal(usesKnitr({ engine: "jupyter" }, parse), false);
  assert.equal(usesKnitr({ knitr: true }, parse), true);
  assert.equal(usesKnitr({ jupyter: "python3" }, parse), false);
  assert.throws(() => usesKnitr({ title: "Test" }, parse), /parsed the document/);
});
