/*
 * heading-ids.test.ts
 *
 * Copyright (C) 2026 by Posit Software, PBC
 *
 * Links to headings with an explicit identifier (`## Introduction {#sec-intro}`).
 * As in Pandoc, the identifier is used exactly as written, and replaces the one
 * generated from the heading's text.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { CancellationToken, CompletionTriggerKind } from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";

import { markdownitParser } from "quarto-core";

import { defaultLsConfiguration } from "../src/service/config";
import { MdPathCompletionProvider } from "../src/service/providers/completion/completion-path";
import { MdLinkProvider } from "../src/service/providers/document-links";
import { MdTableOfContentsProvider, TableOfContents } from "../src/service/toc";
import { logger, memoryLanguageService, memoryWorkspace, qmd } from "./workspace";

const kNone = CancellationToken.None;

function toc(...lines: string[]) {
  return TableOfContents.create(markdownitParser(), qmd("doc.qmd", lines), kNone);
}

async function ids(...lines: string[]) {
  return (await toc(...lines)).entries.map(entry => entry.slug.value);
}

// line of the heading that a link to `#fragment` goes to
async function target(fragment: string, ...lines: string[]) {
  return (await toc(...lines)).lookup(fragment)?.line;
}

// position just after the start of `text`
function at(doc: TextDocument, text: string, offset = 1) {
  const index = doc.getText().indexOf(text);
  assert.notEqual(index, -1, text);
  return doc.positionAt(index + offset);
}

const lines = (found: { range: { start: { line: number } } }[]) =>
  found.map(({ range }) => range.start.line).sort((a, b) => a - b);

for (const id of ["sec-intro", "sec-Results", "1-intro", "fig:plot", "a.b", "été"]) {
  test(`uses the explicit identifier {#${id}} as written`, async () => {
    assert.deepEqual(await ids(`## Heading {#${id}}`), [id]);
    assert.equal(await target(id, `## Heading {#${id}}`), 0);
  });
}

test("an explicit identifier replaces the generated one", async () => {
  assert.equal(await target("introduction", "## Introduction {#sec-intro}"), undefined);
});

test("a link has to match an explicit identifier exactly", async () => {
  assert.equal(await target("sec-results", "## Heading {#sec-Results}"), undefined);
  assert.equal(await target("figplot", "## Heading {#fig:plot}"), undefined);
});

test("headings without an explicit identifier keep the generated one", async () => {
  assert.deepEqual(await ids("## Some Methods {.unnumbered}", "", "## More Methods {-}"), ["some-methods", "more-methods"]);
  assert.equal(await target("Some-Methods", "## Some Methods"), 0);
});

test("generated identifiers do not reuse an explicit one", async () => {
  assert.deepEqual(await ids("## A {#results}", "", "## Results"), ["results", "results-1"]);
  assert.deepEqual(await ids("## Later", "", "## B {#later}", "", "## Later"), ["later", "later", "later-1"]);
  // not the same identifier
  assert.deepEqual(await ids("## Intro {#1-intro}", "", "## Intro"), ["1-intro", "intro"]);
});

test("prefers the heading whose identifier matches exactly", async () => {
  const doc = ["## Intro", "", "## Other {#Intro}"];
  assert.equal(await target("intro", ...doc), 0);
  assert.equal(await target("Intro", ...doc), 2);
});

const doc = qmd("doc.qmd", [
  "## Introduction {#sec-Intro}",         // 0
  "",
  "## Methods",                           // 2
  "",
  "A [first](#sec-Intro) link.",          // 4
  "A [second](#sec-Intro) link.",         // 5
  "A [wrong case](#sec-intro) link.",     // 6
  "A [generated](#introduction) link.",   // 7
  "To [methods](#methods).",              // 8
  "To [other](other.qmd#sec-Other).",     // 9
  "",
]);
const other = qmd("other.qmd", [
  "Text",
  "",
  "## Section {#sec-Other}",              // 2
  "",
  "[back](doc.qmd#sec-Intro)",            // 4
  "",
]);
const service = () => memoryLanguageService([doc, other]);

test("go to definition finds an explicit identifier", async () => {
  const definition = async (text: string) => {
    const found = await service().getDefinition(doc, at(doc, text, 3), kNone);
    return [found ?? []].flat().map(({ uri, range }) => [uri, range.start.line]);
  };
  assert.deepEqual(await definition("(#sec-Intro)"), [[doc.uri, 0]]);
  assert.deepEqual(await definition("#sec-Other)"), [[other.uri, 2]]);
  assert.deepEqual(await definition("(#sec-intro)"), []);
  assert.deepEqual(await definition("(#introduction)"), []);
});

test("find references finds links to an explicit identifier", async () => {
  const references = async (text: string) => {
    const found = await service().getReferences(doc, at(doc, text, 3), { includeDeclaration: true }, kNone);
    return [doc, other].map(({ uri }) => lines(found.filter(location => location.uri === uri)));
  };
  // from the heading, and from a link to it
  assert.deepEqual(await references("## Introduction"), [[0, 4, 5], [4]]);
  assert.deepEqual(await references("(#sec-Intro)"), [[0, 4, 5], [4]]);
  assert.deepEqual(await references("## Methods"), [[2, 8], []]);
});

test("highlights the heading and links with an explicit identifier", async () => {
  const highlights = async (text: string) =>
    lines(await service().getDocumentHighlights(doc, at(doc, text, 3), kNone));
  assert.deepEqual(await highlights("## Introduction"), [0, 4, 5]);
  assert.deepEqual(await highlights("(#sec-Intro)"), [0, 4, 5]);
  assert.deepEqual(await highlights("(#methods)"), [2, 8]);
});

test("completion suggests explicit identifiers", async () => {
  const draft = qmd("draft.qmd", ["## Introduction {#sec-Intro}", "", "## Methods", "", "## Odd {#100%}", "", "[see](#)", ""]);
  const config = defaultLsConfiguration();
  const parser = markdownitParser();
  const workspace = memoryWorkspace([draft]);
  const tocs = new MdTableOfContentsProvider(parser, workspace, logger);
  const links = new MdLinkProvider(config, parser, workspace, tocs, logger);
  const provider = new MdPathCompletionProvider(config, workspace, parser, links, tocs);
  const context = { triggerKind: CompletionTriggerKind.Invoked };
  const items = await provider.provideCompletionItems(draft, at(draft, "(#", 2), context, kNone);
  const labels = (items ?? []).map(item => item.label).filter(label => label.startsWith("#"));
  assert.deepEqual(labels, ["#sec-Intro", "#methods", "#100%"]);
});
