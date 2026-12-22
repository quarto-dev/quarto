/*
 * toc.test.ts
 *
 * Copyright (C) 2026 by Posit Software, PBC
 */

import assert from "node:assert/strict";
import test from "node:test";

import { CancellationToken } from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";

import { markdownitParser } from "quarto-core";

import { TableOfContents, TocEntryType } from "../src/service/toc";

function toc(markdown: string, uri = "file:///test.qmd") {
  const doc = TextDocument.create(uri, "quarto", 1, markdown);
  return TableOfContents.create(markdownitParser(), doc, CancellationToken.None);
}

// names of the code cell entries in the toc of `markdown`
async function codeCellNames(markdown: string, uri?: string) {
  return (await toc(markdown, uri)).entries
    .filter(entry => entry.type === TocEntryType.CodeCell)
    .map(entry => entry.text);
}

function cell(header: string, ...body: string[]) {
  return ["```" + header, ...body, "```", ""].join("\n");
}

for (const [header, label] of [
  // first unnamed option
  ["{r abc}", "abc"],
  ["{r, abc}", "abc"],
  ["{r abc, echo=FALSE}", "abc"],
  ["{r,abc}", "abc"],
  ["{r   abc   }", "abc"],
  ["{r abc def}", "abc def"],
  ["{r fig-1.a_b}", "fig-1.a_b"],
  ['{r "abc"}', "abc"],
  ["{r 'abc', echo=FALSE}", "abc"],
  // label= option
  ['{r, label="abc"}', "abc"],
  ["{r echo=FALSE, label = 'abc'}", "abc"],
  ['{r fig.cap="a {b}, c", label="abc"}', "abc"],
  ['{r fig.cap="}", label="abc"}', "abc"],
  ['{r "", label="abc"}', "abc"],
] as const) {
  test(`uses the label from the chunk header ${header}`, async () => {
    assert.deepEqual(await codeCellNames(cell(header, "1 + 1")), [label]);
  });
}

for (const header of [
  "{r}",
  "{r }",
  "{r, }",
  "{r echo=FALSE}",
  "{r, echo=FALSE}",
  '{r "  "}',
  '{r, label="  "}',
  '{r fig.cap="label=x"}',
  '{r ref.label="abc"}',
  `{r, label="abc'}`,
  // not a label: knitr wants a space or comma after the engine
  "{r.abc}",
  "{r.abc def}",
]) {
  test(`has no label for the chunk header ${header}`, async () => {
    // (an .Rmd file, as knitr renders it whether or not `header` is an R cell)
    assert.deepEqual(await codeCellNames(cell(header, "1 + 1"), "file:///test.Rmd"), ["(code cell)"]);
  });
}

function frontMatter(...yaml: string[]) {
  return ["---", ...yaml, "---", "", ""].join("\n");
}

const kPythonCell = cell("{python abc}", "1 + 1");
const kRCell = cell("{r def}", "1 + 1");

// knitr reads labels from the header for every engine
for (const [name, markdown, uri, names] of [
  ["an .Rmd file", kPythonCell, "file:///test.Rmd", ["abc"]],
  ["an .rmd file", kPythonCell, "file:///test.rmd", ["abc"]],
  ["an .rmarkdown file", kPythonCell, "file:///test.rmarkdown", ["abc"]],
  ["an .Rmd file from git", kPythonCell, "git:/test.Rmd?%7B%22ref%22%3A%22HEAD%22%7D", ["abc"]],
  // quarto doesn't look at the front matter of an .Rmd file for its engine
  ["an .Rmd file with a jupyter option", frontMatter("jupyter: python3") + kPythonCell, "file:///test.Rmd", ["abc"]],
  ["engine: knitr", frontMatter("engine: knitr") + kPythonCell, undefined, ["abc"]],
  ["a knitr option", frontMatter("knitr:", "  opts_chunk:", "    echo: false") + kPythonCell, undefined, ["abc"]],
  ["an R cell", [kPythonCell, kRCell].join("\n"), undefined, ["abc", "def"]],
  ["an R cell in an unsaved document", [kPythonCell, kRCell].join("\n"), "untitled:Untitled-1", ["abc", "def"]],
] as [string, string, string | undefined, string[]][]) {
  test(`shows header labels in a knitr document: ${name}`, async () => {
    assert.deepEqual(await codeCellNames(markdown, uri), names);
  });
}

for (const [name, markdown, uri] of [
  ["only Python cells", kPythonCell],
  ["only Python cells, in an unsaved document", kPythonCell, "untitled:Untitled-1"],
  ["only Julia cells", cell("{julia abc}", "1 + 1")],
  ["only OJS cells", cell("{ojs abc}", "1 + 1")],
  ["engine: jupyter", frontMatter("engine: jupyter") + kPythonCell],
  ["engine: jupyter with an R cell", frontMatter("engine: jupyter") + kRCell],
  ["a jupyter option with an R cell", frontMatter("jupyter: ir") + kRCell],
  ["a label option in the header", cell('{python, label="abc"}', "1 + 1")],
  ["a .qmd file in a folder named like an .Rmd file", kPythonCell, "file:///test.Rmd/test.qmd"],
] as [string, string, string?][]) {
  test(`shows no header labels in other documents: ${name}`, async () => {
    assert.deepEqual(await codeCellNames(markdown, uri), ["(code cell)"]);
  });
}

test("shows labels from cell option comments in every document", async () => {
  const body = cell("{python abc}", "#| label: def", "1 + 1");
  assert.deepEqual(await codeCellNames(body), ["def"]);
  assert.deepEqual(await codeCellNames(frontMatter("engine: jupyter") + body), ["def"]);
  assert.deepEqual(await codeCellNames(frontMatter("engine: knitr") + body), ["def"]);
});

test("follows a change of the document's engine", async () => {
  const parser = markdownitParser();
  const names = async (version: number, markdown: string) => {
    const doc = TextDocument.create("file:///test.qmd", "quarto", version, markdown);
    const { entries } = await TableOfContents.create(parser, doc, CancellationToken.None);
    return entries.map(entry => entry.text);
  };
  assert.deepEqual(await names(1, kPythonCell), ["(code cell)"]);
  assert.deepEqual(await names(2, [kPythonCell, kRCell].join("\n")), ["abc", "def"]);
  assert.deepEqual(await names(3, frontMatter("engine: jupyter") + kPythonCell), ["(code cell)"]);
});

test("uses the label from a cell option comment", async () => {
  assert.deepEqual(await codeCellNames(cell("{r}", "#| label: def", "1 + 1")), ["def"]);
});

test("prefers the cell option comment to the chunk header", async () => {
  assert.deepEqual(await codeCellNames(cell("{r abc}", "#| label: def", "1 + 1")), ["def"]);
});

test("reads the chunk header of an indented cell", async () => {
  for (const indent of ["    ", "\t"]) {
    const markdown = ["1. Item", "", ...["```{r abc}", "1 + 1", "```"].map(line => indent + line), ""].join("\n");
    assert.deepEqual(await codeCellNames(markdown), ["abc"]);
  }
});

test("reads the chunk header of a cell in a block quote", async () => {
  const markdown = ["> ```{r abc}", "> 1 + 1", "> ```", ""].join("\n");
  assert.deepEqual(await codeCellNames(markdown), ["abc"]);
});

test("reads chunk headers with longer fences, trailing spaces and CRLF", async () => {
  const markdown = ["````{r abc}  ", "1 + 1", "````", "", "```{r def}", "1 + 1", "```", ""].join("\r\n");
  assert.deepEqual(await codeCellNames(markdown), ["abc", "def"]);
});

test("labels each cell from its own header", async () => {
  const markdown = [cell("{r abc}", '"hello"'), cell("{r}", "#| label: def", '"hello"'), cell("{r}", "1")].join("\n");
  assert.deepEqual(await codeCellNames(markdown), ["abc", "def", "(code cell)"]);
});

test("reads long malformed chunk headers in linear time", async () => {
  const start = performance.now();
  assert.deepEqual(await codeCellNames(cell("{" + "a".repeat(50_000), "1"), "file:///test.Rmd"), ["(code cell)"]);
  assert.deepEqual(await codeCellNames(cell("{r a" + " ".repeat(50_000) + "=1}", "1")), ["(code cell)"]);
  assert.ok(performance.now() - start < 1000);
});

test("lookup does not find a code cell by its header label", async () => {
  for (const header of ["{r setup, include=FALSE}", '{r, label="setup"}']) {
    const contents = await toc(cell(header, "1"));
    assert.deepEqual(contents.entries.map(entry => entry.text), ["setup"]);
    assert.equal(contents.lookup("setup"), undefined);
  }
});

test("lookup finds a code cell by the label in a cell option comment", async () => {
  const contents = await toc(cell("{r abc}", "#| label: fig-1", "plot(1)"));
  assert.equal(contents.lookup("fig-1"), contents.entries[0]);
  assert.equal(contents.lookup("abc"), undefined);
});

test("header labels do not change the slugs of headings", async () => {
  const contents = await toc([
    cell("{r setup, include=FALSE}", "1"), "# Setup", "", cell("{r setup-1}", "2"), "# Setup", ""
  ].join("\n"));
  const headings = contents.entries.filter(entry => entry.type === TocEntryType.Header);
  assert.deepEqual(headings.map(entry => entry.slug.value), ["setup", "setup-1"]);
  assert.equal(contents.lookup("setup"), headings[0]);
  assert.equal(contents.lookup("setup-1"), headings[1]);
});

test("cells with a header label have the slugs of cells without a label", async () => {
  const slugs = async (...headers: string[]) =>
    (await toc(headers.map(header => cell(header, "1")).join("\n"))).entries.map(entry => entry.slug.value);
  assert.deepEqual(await slugs("{r abc}", "{r}", '{r, label="def"}'), await slugs("{r}", "{r}", "{r}"));
});
