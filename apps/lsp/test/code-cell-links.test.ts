/*
 * code-cell-links.test.ts
 *
 * Copyright (C) 2026 by Posit Software, PBC
 *
 * What the labels of code cells mean to the providers that use the table of
 * contents. A label in a chunk header (`{r setup}`) is the name of the cell in
 * the outline, but not a link target, as knitr writes no anchor for a plain
 * chunk label.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { CancellationToken, CompletionTriggerKind, Event } from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";
import { DocumentSymbol } from "vscode-languageserver-types";
import { URI } from "vscode-uri";

import { Document, markdownitParser } from "quarto-core";

import { defaultLsConfiguration } from "../src/service/config";
import { ILogger } from "../src/service/logging";
import { MdPathCompletionProvider } from "../src/service/providers/completion/completion-path";
import { MdDefinitionProvider } from "../src/service/providers/definitions";
import { DiagnosticCode, DiagnosticComputer, DiagnosticLevel, DiagnosticOptions } from "../src/service/providers/diagnostics";
import { createWorkspaceLinkCache, MdLinkProvider } from "../src/service/providers/document-links";
import { MdDocumentSymbolProvider } from "../src/service/providers/document-symbols";
import { MdTableOfContentsProvider } from "../src/service/toc";
import { IWorkspace } from "../src/service/workspace";

const logger = {
  level: 0, log() { }, logTrace() { }, logDebug() { }, logInfo() { }, logWarn() { }, logError() { }, logNotification() { }, logRequest() { }
} as unknown as ILogger;

const diagnosticOptions: DiagnosticOptions = {
  enabled: true,
  validateReferences: DiagnosticLevel.warning,
  validateFragmentLinks: DiagnosticLevel.warning,
  validateFileLinks: DiagnosticLevel.warning,
  validateMarkdownFileLinkFragments: DiagnosticLevel.warning,
  validateUnusedLinkDefinitions: DiagnosticLevel.ignore,
  validateDuplicateLinkDefinitions: DiagnosticLevel.ignore,
  ignoreLinks: [],
};

// the providers for a workspace of files (by name) that are all open
function workspaceOf(files: Record<string, string>) {
  const docs = new Map<string, Document>(Object.entries(files).map(([name, text]) => {
    const uri = `file:///${name}`;
    return [uri, TextDocument.create(uri, "quarto", 1, text)];
  }));
  const noEvent: Event<never> = () => ({ dispose() { } });
  const workspace: IWorkspace = {
    workspaceFolders: [URI.parse("file:///")],
    onDidChangeMarkdownDocument: noEvent,
    onDidCreateMarkdownDocument: noEvent,
    onDidDeleteMarkdownDocument: noEvent,
    getAllMarkdownDocuments: async () => docs.values(),
    hasMarkdownDocument: uri => docs.has(uri.toString()),
    openMarkdownDocument: async uri => docs.get(uri.toString()),
    stat: async uri => docs.has(uri.toString()) ? { isDirectory: false } : undefined,
    readDirectory: async () => [],
  };

  const config = defaultLsConfiguration();
  const parser = markdownitParser();
  const tocProvider = new MdTableOfContentsProvider(parser, workspace, logger);
  const linkProvider = new MdLinkProvider(config, parser, workspace, tocProvider, logger);
  const doc = (name: string) => docs.get(`file:///${name}`)!;
  // position after `text` in the file
  const after = (name: string, text: string) => {
    const index = doc(name).getText().indexOf(text);
    assert.notEqual(index, -1);
    return doc(name).positionAt(index + text.length);
  };

  return {
    async outline(name: string) {
      const symbols = new MdDocumentSymbolProvider(config, tocProvider, linkProvider, logger);
      const names = (all: DocumentSymbol[]): string[] =>
        all.flatMap(symbol => [symbol.name, ...names(symbol.children ?? [])]);
      return names(await symbols.provideDocumentSymbols(doc(name), {}, CancellationToken.None));
    },
    async diagnostics(name: string) {
      const computer = new DiagnosticComputer(config, workspace, linkProvider, tocProvider, logger);
      const { diagnostics } = await computer.compute(doc(name), diagnosticOptions, CancellationToken.None);
      return diagnostics.map(diagnostic => [diagnostic.code, diagnostic.data.fragment ?? diagnostic.data.hrefText]);
    },
    async completions(name: string, text: string) {
      const completion = new MdPathCompletionProvider(config, workspace, parser, linkProvider, tocProvider);
      const context = { triggerKind: CompletionTriggerKind.Invoked };
      const items = await completion.provideCompletionItems(doc(name), after(name, text), context, CancellationToken.None);
      return (items ?? []).map(item => item.label);
    },
    async definitionLines(name: string, text: string) {
      const linkCache = createWorkspaceLinkCache(parser, workspace);
      const definitions = new MdDefinitionProvider(config, workspace, tocProvider, linkCache);
      const found = await definitions.provideDefinition(doc(name), after(name, text), CancellationToken.None);
      return [found ?? []].flat().map(location => location.range.start.line);
    },
  };
}

const kSetupCell = ["```{r setup, include=FALSE}", "1 + 1", "```", ""];

test("a link to a header label is broken", async () => {
  for (const name of ["test.Rmd", "test.qmd"]) {
    const workspace = workspaceOf({ [name]: [...kSetupCell, "[see](#setup)", ""].join("\n") });
    assert.deepEqual(await workspace.outline(name), ["setup"]);
    assert.deepEqual(await workspace.diagnostics(name), [[DiagnosticCode.link_noSuchHeaderInOwnFile, "#setup"]]);
    assert.deepEqual(await workspace.definitionLines(name, "[see](#se"), []);
  }
});

test("a link to a header label in another file is broken", async () => {
  const workspace = workspaceOf({
    "a.qmd": "[see](b.qmd#setup) and [see](b.qmd#other)\n",
    "b.qmd": [...kSetupCell, "# Other", ""].join("\n"),
  });
  assert.deepEqual(await workspace.diagnostics("a.qmd"), [[DiagnosticCode.link_noSuchHeaderInFile, "setup"]]);
});

test("completion does not suggest header labels", async () => {
  const workspace = workspaceOf({ "test.Rmd": [...kSetupCell, "# Heading", "", "[see](#)", ""].join("\n") });
  const completions = await workspace.completions("test.Rmd", "[see](#");
  assert.ok(completions.includes("#heading"), completions.join(", "));
  assert.ok(!completions.includes("#setup"), completions.join(", "));
});

test("a link to a heading ignores a cell with the same header label", async () => {
  const workspace = workspaceOf({ "test.Rmd": [...kSetupCell, "# Setup", "", "[see](#setup)", ""].join("\n") });
  assert.deepEqual(await workspace.outline("test.Rmd"), ["setup", "Setup"]);
  assert.deepEqual(await workspace.diagnostics("test.Rmd"), []);
  assert.deepEqual(await workspace.definitionLines("test.Rmd", "[see](#se"), [kSetupCell.length]);
  const completions = await workspace.completions("test.Rmd", "[see](#");
  assert.deepEqual(completions.filter(label => label.startsWith("#setup")), ["#setup"]);
});

test("a label in a cell option comment is still a link target", async () => {
  const workspace = workspaceOf({
    "test.qmd": ["```{r}", "#| label: fig-1", "plot(1)", "```", "", "[see](#fig-1)", ""].join("\n")
  });
  assert.deepEqual(await workspace.outline("test.qmd"), ["fig-1"]);
  assert.deepEqual(await workspace.diagnostics("test.qmd"), []);
  assert.ok((await workspace.completions("test.qmd", "[see](#")).includes("#fig-1"));
});

test("the outline shows header labels only in knitr documents", async () => {
  const cell = ["```{python abc}", "1 + 1", "```", ""].join("\n");
  const workspace = workspaceOf({
    "test.Rmd": cell,
    "knitr.qmd": "---\nengine: knitr\n---\n\n" + cell,
    "jupyter.qmd": "---\nengine: jupyter\n---\n\n" + cell,
    "python.qmd": cell,
  });
  assert.deepEqual(await workspace.outline("test.Rmd"), ["abc"]);
  assert.deepEqual(await workspace.outline("knitr.qmd"), ["abc"]);
  assert.deepEqual(await workspace.outline("jupyter.qmd"), ["(code cell)"]);
  assert.deepEqual(await workspace.outline("python.qmd"), ["(code cell)"]);
});
