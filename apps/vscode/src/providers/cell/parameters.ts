/*
 * parameters.ts
 *
 * Loads a document's parameters before cells that are run interactively: a
 * Jupyter document's parameters cell, or the `params` that a knitr document
 * declares in its front matter.
 *
 * Copyright (C) 2026 by Posit Software, PBC
 */

import { Position, Range, TextDocument, Uri, window, workspace } from "vscode";

import {
  Token,
  TokenCodeBlock,
  isExecutableLanguageBlock,
  languageNameFromBlock,
  partitionYamlFrontMatter
} from "quarto-core";

import { CellExecutor, ExtensionHost } from "../../host";
import { isKnitrDocument, rRawString } from "../../host/executors";
import { isInlineOutputEnabled } from "../../host/positron";
import { documentFrontMatterYaml } from "../../markdown/document";
import { MarkdownEngine } from "../../markdown/engine";
import { cellMetadataForBlock, codeWithoutOptionsFromBlock, executeInteractive } from "./executors";
import { cellOptionsForToken, kExecuteEval } from "./options";

const kParametersTag = "parameters";

/**
 * The cell that holds a Jupyter document's parameters: the first cell tagged
 * `parameters` (`#| tags: [parameters]`), as papermill and `quarto render -P`
 * read it.
 */
export function parametersCell(tokens: Token[]): TokenCodeBlock | undefined {
  return tokens.find((token): token is TokenCodeBlock => {
    if (!isExecutableLanguageBlock(token)) {
      return false;
    }
    const tags = cellOptionsForToken(token)["tags"];
    return Array.isArray(tags) ? tags.includes(kParametersTag) : tags === kParametersTag;
  });
}

/**
 * The lines of front matter that declare a knitr document's `params`: the
 * `params` key and all that is nested under it, as written, so that tags such
 * as `!expr` are kept for knitr to read.
 *
 * For example, for the front matter `title: Report\nparams:\n  alpha: 0.1\n
 * day: !expr Sys.Date()\nengine: knitr`:
 *
 * ```
 * ["params:", "  alpha: 0.1", "  day: !expr Sys.Date()"]
 * ```
 */
const isParamsKey = (line: string) => /^params\s*:/.test(line);
const isBlankOrComment = (line: string) => /^\s*(#.*)?$/.test(line);
const isIndented = (line: string) => /^\s/.test(line);
// top level keys start in the first column: what is nested under a key is
// indented, except for the `}` or `]` that closes a flow collection, as in
// `params: {` ... `}`
const isTopLevelKey = (line: string) => !isBlankOrComment(line) && !isIndented(line) && !/^[}\]]/.test(line);
export function frontMatterParametersLines(frontMatterYaml: string): string[] | undefined {
  const lines = frontMatterYaml.split(/\r?\n/);
  const paramsIndex = lines.findIndex(isParamsKey);
  if (paramsIndex === -1) {
    return undefined;
  }
  const paramsLine = lines[paramsIndex];

  // the lines under `params:`, up to the next top level key
  const linesAfterParams = lines.slice(paramsIndex + 1);
  const nextKeyIndex = linesAfterParams.findIndex(isTopLevelKey);
  const nestedLines = nextKeyIndex === -1 ? linesAfterParams : linesAfterParams.slice(0, nextKeyIndex);

  // blank lines and comments at the end belong to what follows
  while (nestedLines.length > 0 && isBlankOrComment(nestedLines[nestedLines.length - 1])) {
    nestedLines.pop();
  }

  // a value written on the `params:` line itself, as in `params: {alpha: 0.1}`
  const valueOnParamsLine = paramsLine.replace(/^params\s*:/, "").replace(/#.*$/, "").trim();
  if (nestedLines.length === 0 && valueOnParamsLine.length === 0) {
    return undefined;
  }
  return [paramsLine, ...nestedLines];
}

/**
 * The lines of `document`'s front matter that declare its `params` (see
 * `frontMatterParametersLines`). Read from the text, without parsing the
 * YAML: knitr reads YAML that the extension's parser rejects (e.g. the `}`
 * of `params: {` ... `}` in the first column).
 */
function documentParametersLines(engine: MarkdownEngine, document: TextDocument): string[] | undefined {
  const frontMatter = partitionYamlFrontMatter(document.getText())?.yaml ?? documentFrontMatterYaml(engine, document);
  return frontMatterParametersLines(frontMatter);
}

/**
 * R code that defines `params` as rendering a knitr document does: knitr
 * reads the values out of the front matter (see `frontMatterParametersLines`),
 * evaluating any that are R expressions. Unlike at render, `params` is not
 * locked, so that it can be loaded again once the front matter is edited.
 * In a session without knitr, the code fails with an error that says to
 * install it, and leaves `params` as it is.
 *
 * The YAML goes in an R raw string, as it is written in the document: where
 * the host cannot run the code silently (see `runKnitrParametersCode`), the user
 * sees it in the console.
 *
 * For example, for `["params:", "  alpha: 0.1"]`:
 *
 * ```r
 * if (requireNamespace("knitr", quietly = TRUE)) params <- lapply(knitr::knit_params_yaml(r"--(params:
 *   alpha: 0.1
 * )--"), function(param) param$value) else stop("Install the knitr package to load this document's params.", call. = FALSE)
 * ```
 */
export function knitrParametersCode(parametersLines: string[]): string {
  // ends in a line break, so that the raw string closes on a line of its own
  const yaml = rRawString(parametersLines.map((line) => `${line}\n`).join(""));
  const loadParams = `params <- lapply(knitr::knit_params_yaml(${yaml}), function(param) param$value)`;
  const explainNoKnitr = `stop("Install the knitr package to load this document's params.", call. = FALSE)`;
  // a single statement: the lines break only within the raw string, and
  // `else` follows on the line that ends the `if` branch
  return `if (requireNamespace("knitr", quietly = TRUE)) ${loadParams} else ${explainNoKnitr}\n`;
}

/**
 * Runs `code`, which defines `params` (see `knitrParametersCode`), with
 * `executor`. Where the executor can run code silently (in Positron), it does,
 * and shows errors and what was written to standard error in a notification.
 * Elsewhere (in VS Code), the code and its errors show in the console.
 */
async function runKnitrParametersCode(
  executor: CellExecutor,
  code: string,
  document: TextDocument,
  onFailed: () => void
): Promise<void> {
  const editorUri = document.isUntitled ? undefined : document.uri;
  if (executor.executeSilently === undefined) {
    // the user sees the code, so a blank line sets it apart from the cell's
    return executor.execute([code], editorUri, undefined, { onFailed, blankLineAfter: true });
  }

  const { error, stderr } = await executor.executeSilently(code, editorUri);
  // the error's message can be among what was written to standard error
  const errorMessage = error?.message.trim() ?? "";
  const details = [stderr.trim(), stderr.includes(errorMessage) ? "" : errorMessage]
    .filter((text) => text.length > 0)
    .join("\n");
  if (error !== undefined) {
    onFailed();
    // not awaited: it resolves when the notification is dismissed
    void window.showWarningMessage(
      details.length > 0
        ? `Could not load this document's params: ${details}`
        : "Could not load this document's params."
    );
  } else if (details.length > 0) {
    void window.showWarningMessage(`Loading this document's params: ${details}`);
  }
}

/**
 * For each document (by uri), the parameters code that was last run and the
 * session it ran in (see `sessionKey`). Only the latest session is kept: a
 * new one replaces it. The parameters cell is run again when its code changes
 * or the session is another one, which in Positron includes a restarted one.
 * VS Code cannot tell sessions apart, so there a restart goes unnoticed until
 * the user runs the Load Parameters command (see `loadParameters`).
 *
 * For example, after running cells of `report.qmd` in a Positron Python
 * console that has restarted once (the parts of a session key are joined by
 * newlines, and the last part is empty when the host cannot tell sessions
 * apart, as in VS Code):
 *
 * ```
 * Map {
 *   "file:///work/report.qmd" => {
 *     sessionKey: "python\nconsole\npython-1a2b3c#1",
 *     code: "alpha = 0.1\nratio = 2\n"
 *   }
 * }
 * ```
 */
const loadedParameters = new Map<string, { sessionKey: string; code: string; }>();

/** Forget which of a document's parameters have been run. */
export function forgetLoadedParameters(document: Uri) {
  loadedParameters.delete(document.toString());
}

/** Forget which parameters have been run, in every document. */
export function forgetAllLoadedParameters() {
  loadedParameters.clear();
}

function isAutoLoadParametersOn(document: TextDocument): boolean {
  return workspace.getConfiguration("quarto", document.uri).get("cells.autoLoadParameters", true);
}

/**
 * The executor for `language` cells in `document`, which first loads the
 * document's parameters when they are not loaded yet: the `params` in the
 * front matter of a knitr document (see `withKnitrParameters`), and otherwise
 * the parameters cell (see `withJupyterParametersCell`).
 */
export async function cellExecutorWithParameters(
  host: ExtensionHost,
  language: string,
  document: TextDocument,
  engine: MarkdownEngine,
  silent?: boolean
): Promise<CellExecutor | undefined> {
  const executor = await host.cellExecutorForLanguage(language, document, engine, silent);
  if (executor === undefined || !isAutoLoadParametersOn(document)) {
    return executor;
  }
  if (isKnitrDocument(document, engine)) {
    // only R cells read `params` (and only their executor runs R code as is)
    return language === "r" ? withKnitrParametersYaml(executor, host, document, engine) : executor;
  }
  return withJupyterParametersCell(executor, host, language, document, engine);
}

/**
 * Keeps track of whether a document's parameters code has run in the session
 * that its `runtimeLanguage` cells run in (see `loadedParameters`).
 */
interface LoadedParametersTracker {
  /** Whether `code` is what last ran, in the session that cells run in now. */
  isLoaded(code: string, inline: boolean): Promise<boolean>;
  markLoaded(code: string, inline: boolean): Promise<{ sessionKey: string, code: string; }>;
  /**
   * Runs `code` in the console with `run`, which calls `onFailed` when the
   * code fails. The code counts as loaded while it runs, so that a run
   * started meanwhile doesn't load it too. When `run` rejects or the code
   * fails, what was loaded before is put back, so that the next run loads the
   * code again.
   */
  load(code: string, run: (onFailed: () => void) => Promise<void>): Promise<void>;
}

function loadedParametersTracker(
  host: ExtensionHost,
  runtimeLanguage: string,
  document: TextDocument
): LoadedParametersTracker {
  // identifies the session that `runtimeLanguage` cells of this document run
  // in (the one for inline output when `inline`)
  const sessionKey = async (inline: boolean) => {
    const session = await host.cellSessionKey?.(runtimeLanguage, document, inline);
    return [
      runtimeLanguage,
      inline ? "inline" : "console",
      session ?? ""
    ].join("\n");
  };

  const documentKey = document.uri.toString();
  const isLoaded = async (code: string, inline: boolean) => {
    const loaded = loadedParameters.get(documentKey);
    return loaded?.code === code && loaded.sessionKey === await sessionKey(inline);
  };
  const markLoaded = async (code: string, inline: boolean) => {
    const loaded = { sessionKey: await sessionKey(inline), code };
    loadedParameters.set(documentKey, loaded);
    return loaded;
  };

  return {
    isLoaded,
    markLoaded,
    load: async (code, run) => {
      const previous = loadedParameters.get(documentKey);
      const current = await markLoaded(code, false);
      const restorePrevious = () => {
        // unless the entry has been replaced or forgotten since
        if (loadedParameters.get(documentKey) !== current) {
          return;
        }
        if (previous === undefined) {
          loadedParameters.delete(documentKey);
        } else {
          loadedParameters.set(documentKey, previous);
        }
      };

      let failed = false;
      try {
        await run(() => { failed = true; });
      } catch (error) {
        restorePrevious();
        throw error;
      }
      if (failed) {
        restorePrevious();
        return;
      }
      // marked again, as running can be what starts the session (in Positron,
      // when no console is open yet)
      await markLoaded(code, false);
    }
  };
}

/**
 * Defines `params` with `executor`, the one for R cells of the knitr
 * `document` (see `runKnitrParametersCode`), unless what the front matter
 * declares is loaded already. Answers whether the front matter declares any.
 */
function knitrParametersLoader(
  executor: CellExecutor,
  host: ExtensionHost,
  document: TextDocument,
  engine: MarkdownEngine
): () => Promise<boolean> {
  const runtimeLanguage = host.cellRuntimeLanguage?.("r", document, engine) ?? "r";
  const tracker = loadedParametersTracker(host, runtimeLanguage, document);

  return async () => {
    const lines = documentParametersLines(engine, document);
    if (lines === undefined) {
      return false;
    }
    const code = knitrParametersCode(lines);
    if (!(await tracker.isLoaded(code, false))) {
      await tracker.load(code, (onFailed) => runKnitrParametersCode(executor, code, document, onFailed));
    }
    return true;
  };
}

/**
 * Wraps the executor for R cells of a knitr document, so that it first
 * defines `params` from the front matter (see `knitrParametersCode`) when that
 * has not been done yet, or the `params` there have changed since.
 *
 * Cells that run with inline output are run as they are: the code that
 * defines `params` is not in the document, and so cannot run inline.
 */
function withKnitrParametersYaml(
  executor: CellExecutor,
  host: ExtensionHost,
  document: TextDocument,
  engine: MarkdownEngine
): CellExecutor {
  const loadParams = knitrParametersLoader(executor, host, document, engine);

  const wrapped: CellExecutor = {
    ...executor,
    execute: async (blocks, editorUri, executionMetadata, options) => {
      await loadParams();
      return executor.execute(blocks, editorUri, executionMetadata, options);
    },
  };

  if (executor.executeSelection) {
    const executeSelection = executor.executeSelection;
    wrapped.executeSelection = async () => {
      await loadParams();
      return executeSelection();
    };
  }

  if (executor.executeAtPosition) {
    const executeAtPosition = executor.executeAtPosition;
    wrapped.executeAtPosition = async (uri, position, partOfCell) => {
      await loadParams();
      return executeAtPosition(uri, position, partOfCell);
    };
  }

  return wrapped;
}

/** A Jupyter document's parameters cell, as it is run. */
interface JupyterParametersCellCode {
  language: string;
  code: string;
  range: Range;
  metadata: Record<string, unknown>;
}

/**
 * Finds the document's parameters cell in `tokens` and
 * returns its code, range and metadata.
 *
 * Returns undefined when there is no parameters cell, or when the cell should
 * not be run: it is empty, or has `eval: false`.
 */
function jupyterParametersCellCode(tokens: Token[]): JupyterParametersCellCode | undefined {
  const cell = parametersCell(tokens);
  if (cell === undefined || cellOptionsForToken(cell)[kExecuteEval] === false) {
    return undefined;
  }
  const code = codeWithoutOptionsFromBlock(cell);
  if (code.trim().length === 0) {
    return undefined;
  }
  const range = new Range(
    new Position(cell.range.start.line, cell.range.start.character),
    new Position(cell.range.end.line, cell.range.end.character)
  );
  return { language: languageNameFromBlock(cell), code, range, metadata: cellMetadataForBlock(cell) ?? {} };
}

/**
 * Wraps the executor for `language` cells of a Jupyter document, so that it
 * first runs the document's parameters cell (see `parametersCell`) when that
 * has not run yet, or has changed since.
 */
function withJupyterParametersCell(
  executor: CellExecutor,
  host: ExtensionHost,
  language: string,
  document: TextDocument,
  engine: MarkdownEngine
): CellExecutor {
  const runtimeOf = (lang: string) => host.cellRuntimeLanguage?.(lang, document, engine) ?? lang;
  const tracker = loadedParametersTracker(host, runtimeOf(language), document);

  // the parameters cell of this document, when it shares a runtime with
  // `language` cells and is one that is run
  const findParameters = (): JupyterParametersCellCode | undefined => {
    const parameters = jupyterParametersCellCode(engine.parse(document));
    return parameters !== undefined && runtimeOf(parameters.language) === runtimeOf(language)
      ? parameters
      : undefined;
  };

  // run the parameters cell in the console, unless it has already run there
  const autoLoadParams = async (parameters: JupyterParametersCellCode) => {
    if (await tracker.isLoaded(parameters.code, false)) {
      return;
    }
    await tracker.load(parameters.code, (onFailed) => executor.execute(
      [parameters.code],
      document.isUntitled ? undefined : document.uri,
      [parameters.metadata],
      { onFailed }
    ));
  };

  // whether all of `ranges` start above the parameters cell: cells there can
  // be what the parameters cell needs (e.g. imports), so running them doesn't
  // load the parameters. False when `ranges` is unknown or empty.
  const isAboveParameters = (parameters: JupyterParametersCellCode, ranges: Range[] | undefined) =>
    ranges !== undefined && ranges.length > 0 &&
    ranges.every((range) => range.start.line < parameters.range.start.line);

  // whether `partOfCell` is the parameters cell, in which case the user is
  // running that cell by hand, a piece at a time, or a cell above it (see
  // `isAboveParameters`)
  const isPieceInOrAboveParameters = (parameters: JupyterParametersCellCode, partOfCell: Range) =>
    parameters.range.isEqual(partOfCell) || isAboveParameters(parameters, [partOfCell]);

  // the same for the source editor's selection (see `isPieceInOrAboveParameters`)
  const isSelectionInOrAboveParameters = (parameters: JupyterParametersCellCode) => {
    const editor = window.activeTextEditor;
    return editor?.document.uri.toString() === document.uri.toString() &&
      (parameters.range.contains(editor.selection) || isAboveParameters(parameters, [editor.selection]));
  };

  const wrapped: CellExecutor = {
    ...executor,
    execute: async (blocks, editorUri, executionMetadata, options) => {
      const parameters = findParameters();
      if (parameters === undefined) {
        // execute normally
        return executor.execute(blocks, editorUri, executionMetadata, options);
      }
      // by where the cells are, when the caller says: their code can differ
      // from the parsed code (e.g. in the visual editor, at the end)
      const doesExecutionIncludeParameters = options?.cellRanges
        ? options.cellRanges.some((range) => range.isEqual(parameters.range))
        : options?.partOfCell === undefined && blocks.some((block) => block.trim() === parameters.code.trim());
      if (doesExecutionIncludeParameters) {
        // execute normally then mark params as loaded, unless a block failed
        // (the host doesn't say which, so it may be the parameters)
        let failed = false;
        await executor.execute(blocks, editorUri, executionMetadata, {
          ...options,
          onFailed: (error) => {
            failed = true;
            options?.onFailed?.(error);
          }
        });
        if (!failed) {
          await tracker.markLoaded(parameters.code, false);
        }
        return;
      }
      // a piece of a cell, which the caller says, or whole cells above the
      // parameters cell
      const skipLoad = options?.partOfCell !== undefined
        ? isPieceInOrAboveParameters(parameters, options.partOfCell)
        : isAboveParameters(parameters, options?.cellRanges);
      if (skipLoad) {
        // execute normally
        return executor.execute(blocks, editorUri, executionMetadata, options);
      }

      // execute params code (which marks params as loaded, unless that
      // fails), then execute normally
      await autoLoadParams(parameters);
      await executor.execute(blocks, editorUri, executionMetadata, options);
    },
  };

  if (executor.executeSelection) {
    const executeSelection = executor.executeSelection;
    wrapped.executeSelection = async () => {
      const parameters = findParameters();
      if (parameters !== undefined && !isSelectionInOrAboveParameters(parameters)) {
        await autoLoadParams(parameters);
      }
      return executeSelection();
    };
  }

  if (executor.executeAtPosition) {
    const executeAtPosition = executor.executeAtPosition;
    wrapped.executeAtPosition = async (uri, position, partOfCell) => {
      const parameters = findParameters();
      const skipLoad = parameters === undefined || (partOfCell !== undefined
        ? isPieceInOrAboveParameters(parameters, partOfCell)
        : isSelectionInOrAboveParameters(parameters));
      if (!skipLoad) {
        await autoLoadParams(parameters);
      }
      return executeAtPosition(uri, position, partOfCell);
    };
  }

  if (executor.executeInlineCells) {
    const executeInlineCells = executor.executeInlineCells;
    wrapped.executeInlineCells = async (documentUri, cellRanges, executionMetadata) => {
      const parameters = findParameters();
      if (parameters === undefined || isAboveParameters(parameters, cellRanges)) {
        return executeInlineCells(documentUri, cellRanges, executionMetadata);
      }
      // by where the ranges start: a cell's range can end on the first line of
      // the cell after it, when no blank line is between them
      const runsParameters = cellRanges.some((range) =>
        range.start.line >= parameters.range.start.line && range.start.line < parameters.range.end.line);
      if (!runsParameters && !(await tracker.isLoaded(parameters.code, true))) {
        // the parameters cell runs inline too, ahead of the requested cells
        executionMetadata = [parameters.metadata, ...(executionMetadata ?? cellRanges.map(() => ({})))];
        cellRanges = [parameters.range, ...cellRanges];
      }
      await executeInlineCells(documentUri, cellRanges, executionMetadata);
      // marked loaded also when the parameters cell failed: Positron's
      // `executeInlineCell` does not say whether a cell failed, so the next
      // run doesn't load the parameters again until their code changes, the
      // session restarts, or the user runs Load Parameters
      await tracker.markLoaded(parameters.code, true);
    };
  }

  return wrapped;
}

/**
 * Loads the parameters of `document` now, whether or not they count as
 * loaded: for when the session has restarted and the host cannot tell (as in
 * VS Code). Works with the `quarto.cells.autoLoadParameters` setting off too.
 *
 * Answers `"loaded"` when the parameters were run, `"none"` when the document
 * has none that can be run, `{ noExecutor }` when it has some but nothing can
 * run `noExecutor` cells (e.g. an extension is missing), and `"inline"` for a
 * knitr document whose cells run with inline output: the code that defines
 * `params` is not in the document, and so cannot run inline.
 */
export async function loadParameters(
  host: ExtensionHost,
  document: TextDocument,
  engine: MarkdownEngine
): Promise<"loaded" | "none" | "inline" | { noExecutor: string; }> {
  if (isKnitrDocument(document, engine)) {
    if (documentParametersLines(engine, document) === undefined) {
      return "none";
    }
    const executor = await host.cellExecutorForLanguage("r", document, engine);
    if (executor === undefined) {
      return { noExecutor: "r" };
    }
    if (isInlineOutputEnabled() && !document.isUntitled && executor.executeInlineCells) {
      return "inline";
    }
    forgetLoadedParameters(document.uri);
    return (await knitrParametersLoader(executor, host, document, engine)()) ? "loaded" : "none";
  }

  const parameters = jupyterParametersCellCode(engine.parse(document));
  if (parameters === undefined) {
    return "none";
  }
  // the wrapped executor, so that running the parameters cell counts
  const executor = await cellExecutorWithParameters(host, parameters.language, document, engine);
  if (executor === undefined) {
    return { noExecutor: parameters.language };
  }
  forgetLoadedParameters(document.uri);
  await executeInteractive(executor, [parameters.code], document, [parameters.range], [parameters.metadata]);
  return "loaded";
}
