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

function toc(markdown: string) {
  const doc = TextDocument.create("file:///test.Rmd", "quarto", 1, markdown);
  return TableOfContents.create(markdownitParser(), doc, CancellationToken.None);
}

// names of the code cell entries in the toc of `markdown`
async function codeCellNames(markdown: string) {
  return (await toc(markdown)).entries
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
  // knitr reads labels from the header for every engine
  ["{python abc}", "abc"],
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
  // not a label: knitr wants a space or comma after the engine
  "{r.abc}",
  "{python}",
]) {
  test(`has no label for the chunk header ${header}`, async () => {
    assert.deepEqual(await codeCellNames(cell(header, "1 + 1")), ["(code cell)"]);
  });
}

test("uses the label from a cell option comment", async () => {
  assert.deepEqual(await codeCellNames(cell("{r}", "#| label: def", "1 + 1")), ["def"]);
});

test("prefers the cell option comment to the chunk header", async () => {
  assert.deepEqual(await codeCellNames(cell("{r abc}", "#| label: def", "1 + 1")), ["def"]);
});

test("reads the chunk header of an indented cell", async () => {
  const markdown = ["1. Item", "", "    ```{r abc}", "    1 + 1", "    ```", ""].join("\n");
  assert.deepEqual(await codeCellNames(markdown), ["abc"]);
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
  assert.deepEqual(await codeCellNames(cell("{" + "a".repeat(50_000), "1")), ["(code cell)"]);
  assert.deepEqual(await codeCellNames(cell("{r a" + " ".repeat(50_000) + "=1}", "1")), ["(code cell)"]);
  assert.ok(performance.now() - start < 1000);
});

test("a code cell does not take the slug of a heading with the same text", async () => {
  const contents = await toc([cell("{r setup, include=FALSE}", "1"), "# Setup", ""].join("\n"));
  const heading = contents.entries.find(entry => entry.type === TocEntryType.Header);
  assert.equal(heading?.slug.value, "setup");
  assert.equal(contents.lookup("setup"), heading);
});

test("lookup finds a code cell when no heading has its slug", async () => {
  const contents = await toc(cell("{r fig-1}", "plot(1)"));
  const codeCell = contents.entries.find(entry => entry.type === TocEntryType.CodeCell);
  assert.equal(codeCell?.slug.value, "fig-1");
  assert.equal(contents.lookup("fig-1"), codeCell);
});

test("headings and code cells number repeated slugs apart", async () => {
  const contents = await toc(["# Setup", "", cell("{r setup}", "1"), "# Setup", "", cell("{r setup}", "2")].join("\n"));
  const headings = contents.entries.filter(entry => entry.type === TocEntryType.Header);
  const cells = contents.entries.filter(entry => entry.type === TocEntryType.CodeCell);
  assert.deepEqual(headings.map(entry => entry.slug.value), ["setup", "setup-1"]);
  assert.deepEqual(cells.map(entry => entry.slug.value), ["setup", "setup-1"]);
  assert.equal(contents.lookup("setup"), headings[0]);
  assert.equal(contents.lookup("setup-1"), headings[1]);
});
