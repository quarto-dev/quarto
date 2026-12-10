/*
 * executors.ts
 *
 * Copyright (C) 2022-2026 by Posit Software, PBC
 */

// TODO: implement some terminal based executors
// (e.g. see https://github.com/JeepShen/vscode-markdown-code-runner)


import { TextDocument, Range } from "vscode";

import {
  codeForExecutableLanguageBlock,
  isExecutableLanguageBlock,
  languageNameFromBlock,
  Token,
  TokenCodeBlock,
  TokenMath
} from "quarto-core";

import { lines } from "core";

import { cellOptionsForToken, kExecuteEval, leadingOptionYaml } from "./options";

import { CellExecutor, ExtensionHost } from "../../host";
import { CellExecuteOptions } from "../../host/executors";
import { MarkdownEngine } from "../../markdown/engine";
import { isInlineOutputEnabled } from "../../host/positron";
import { Position } from "vscode";
import { Uri } from "vscode";


/**
 * The languages whose cells can be run in `document`, which the host decides
 * per document (e.g. in Positron, `{sql}` cells run except in a knitr one).
 */
export function documentExecutableLanguages(
  host: ExtensionHost,
  document: TextDocument,
  engine: MarkdownEngine
): ReadonlySet<string> {
  return new Set(host.executableLanguages(false, document, engine));
}

export function blockHasExecutor(languages: ReadonlySet<string>, token?: Token): token is TokenMath | TokenCodeBlock {
  if (token) {
    const language = languageNameFromBlock(token);
    return isExecutableLanguageBlock(token) && languages.has(language);
  } else {
    return false;
  }
}

export function blockIsExecutable(languages: ReadonlySet<string>, token?: Token): token is TokenMath | TokenCodeBlock {
  if (token) {
    return (
      blockHasExecutor(languages, token) && cellOptionsForToken(token)[kExecuteEval] !== false
    );
  } else {
    return false;
  }
}

// extract cell options as execution metadata (returns undefined if no options)
export function cellMetadataForBlock(token: TokenMath | TokenCodeBlock): Record<string, unknown> | undefined {
  const options = cellOptionsForToken(token);
  return Object.keys(options).length > 0 ? options : undefined;
}

/**
 * `code` without its leading cell option lines, written with the language's
 * own comment characters (`#|` for python, `--|` for sql, ...).
 */
export function codeWithoutOptions(language: string, code: string): string {
  const codeLines = lines(code);
  const optionLineCount = leadingOptionYaml(language, codeLines).length;
  return optionLineCount === 0 ? code : codeLines.slice(optionLineCount).join("\n");
}

// skip yaml options for execution
export function codeWithoutOptionsFromBlock(token: TokenMath | TokenCodeBlock) {
  if (isExecutableLanguageBlock(token)) {
    return codeWithoutOptions(languageNameFromBlock(token), codeForExecutableLanguageBlock(token));
  } else {
    return "";
  }
}

export async function executeInteractive(
  executor: CellExecutor,
  blocks: string[],
  document: TextDocument,
  ranges?: Range[],
  metadata?: Record<string, unknown>[],
  options?: CellExecuteOptions
): Promise<void> {
  // If inline output is enabled, the document has a URI, and the executor supports
  // inline execution, use that instead of the standard console execution
  if (isInlineOutputEnabled() &&
    !document.isUntitled &&
    ranges &&
    ranges.length > 0 &&
    executor.executeInlineCells) {
    return await executor.executeInlineCells(document.uri, ranges, metadata);
  }
  const cellRanges = options?.cellRanges ?? ranges;
  return await executor.execute(
    blocks,
    !document.isUntitled ? document.uri : undefined,
    metadata,
    cellRanges ? { ...options, cellRanges } : options
  );
}


export async function executeAtPositionInteractive(executor: CellExecutor, uri: Uri, position: Position, partOfCell?: Range) {
  if (executor?.executeAtPosition) {
    return await executor.executeAtPosition(uri, position, partOfCell);
  }
}
// attempt language aware execution of current selection (returns false
// if the executor doesn't support this, in which case generic
// executeInteractive will be called)
export async function executeSelectionInteractive(executor: CellExecutor) {
  if (executor?.executeSelection) {
    await executor.executeSelection();
    return true;
  } else {
    return false;
  }
}

