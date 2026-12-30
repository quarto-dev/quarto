/*
 * positron.ts
 *
 * Positron-specific functionality.
 *
 * Copyright (C) 2022-2026 by Posit Software, PBC
 */

import * as vscode from 'vscode';
import * as positron from 'positron';

import { ExtensionHost, HostWebviewPanel, HostStatementRangeProvider, HostHelpTopicProvider } from '.';
import { CellExecuteOptions, CellExecutor, SilentExecutionResult, cellExecutorForLanguage, executableLanguages, isKnitrDocument, isKnitrOnlyLanguage, pythonWithReticulate, rcppWithSourceCpp } from './executors';
import { ExecuteQueue } from './execute-queue';
import { MarkdownEngine } from '../markdown/engine';
import { virtualDoc, adjustedPosition, unadjustedRange, withVirtualDocUri, VirtualDocStyle, unadjustedLine } from "../vdoc/vdoc";
import { Position, Range } from 'vscode';
import { Uri } from 'vscode';
import { tryAcquirePositronApi } from '@posit-dev/positron';

/**
 * The canonical Positron setting for enabling Quarto inline output.
 */
export const kInlineOutputEnabledSetting = "quarto.inlineOutput.enabled";

/**
 * The deprecated alias for {@link kInlineOutputEnabledSetting}. Positron keeps
 * this key working during the deprecation window; reads prefer the new key and
 * fall back to this one.
 */
export const kInlineOutputEnabledSettingDeprecated =
  "positron.quarto.inlineOutput.enabled";

/**
 * Check if inline output is enabled in Positron settings.
 * This helper is shared with main.ts for code lens visibility.
 *
 * Prefers the canonical `quarto.inlineOutput.enabled` key and falls back to the
 * deprecated `positron.quarto.inlineOutput.enabled` alias when the new key has
 * not been explicitly set. Uses `inspect` so an explicit `false` on either key
 * is honored over the default.
 */
export function isInlineOutputEnabled(): boolean {
  const config = vscode.workspace.getConfiguration();

  const inspection = config.inspect<boolean>(kInlineOutputEnabledSetting);
  if (isConfigurationSet(inspection)) {
    return config.get<boolean>(kInlineOutputEnabledSetting, false);
  }

  const deprecatedInspection = config.inspect<boolean>(
    kInlineOutputEnabledSettingDeprecated
  );
  if (isConfigurationSet(deprecatedInspection)) {
    return config.get<boolean>(kInlineOutputEnabledSettingDeprecated, false);
  }

  return false;
}

/**
 * Whether a configuration value has been explicitly set at any level (as
 * opposed to falling back to its registered default).
 */
function isConfigurationSet<T>(
  inspection: { globalValue?: T; workspaceValue?: T; workspaceFolderValue?: T; } | undefined
): boolean {
  return (
    inspection?.globalValue !== undefined ||
    inspection?.workspaceValue !== undefined ||
    inspection?.workspaceFolderValue !== undefined
  );
}

/**
 * The languages that extensions declare runtimes for in the `languageRuntimes`
 * contribution of their `package.json`, e.g. `sas` from the SAS extension or
 * `ggsql` from the ggsql extension.
 */
export function contributedRuntimeLanguages(
  extensions: readonly { packageJSON: unknown; }[]
): Set<string> {
  const languages = new Set<string>();
  for (const extension of extensions) {
    const packageJSON = extension.packageJSON as
      { contributes?: { languageRuntimes?: unknown; }; } | undefined;
    const contributions = packageJSON?.contributes?.languageRuntimes;
    if (!Array.isArray(contributions)) {
      continue;
    }
    for (const contribution of contributions) {
      const languageId = (contribution as { languageId?: unknown; } | undefined)?.languageId;
      if (typeof languageId === "string" && languageId.length > 0) {
        languages.add(languageId);
      }
    }
  }
  return languages;
}

/**
 * Languages whose cells can run in a Positron console of the same language.
 * They come from two sources, as in Positron's own check for inline output
 * (`hasLanguageRuntimeProvider`):
 *
 * - the `languageRuntimes` contributions of the installed extensions, which
 *   are known before those extensions activate or discover any runtime, and
 * - the registered runtimes, for an extension that registers a runtime
 *   without declaring the contribution.
 *
 * Both are cached because the checks for whether a cell can run are
 * synchronous. They are tracked only in Positron, so nothing changes in
 * VS Code even when such extensions are installed. Positron can also run
 * cells of other languages in another language's runtime (e.g. `{sql}` cells
 * in ggsql); see {@link positronRuntimeLanguage}.
 *
 * See also https://github.com/posit-dev/positron/issues/17432
 */
let contributedLanguages = new Set<string>();
const registeredLanguages = new Set<string>();

const runtimeLanguagesEmitter = new vscode.EventEmitter<void>();

/**
 * Fires when a language gains or loses a Positron runtime, so that providers
 * such as the cell code lenses can refresh.
 */
export const onDidChangeRuntimeLanguages = runtimeLanguagesEmitter.event;

/**
 * Track the languages with a Positron runtime. Returns a no-op outside
 * Positron. The caller disposes the result on deactivation.
 */
export function trackRuntimeLanguages(outputChannel?: vscode.LogOutputChannel): vscode.Disposable {
  const runtime = tryAcquirePositronApi()?.runtime;
  if (runtime === undefined) {
    return new vscode.Disposable(() => { });
  }
  return trackRuntimeLanguagesWith(runtime, vscode.extensions, outputChannel);
}

/**
 * {@link trackRuntimeLanguages} with the runtime and extensions APIs passed
 * in, for tests.
 */
export function trackRuntimeLanguagesWith(
  runtime: Pick<typeof positron.runtime, "getRegisteredRuntimes" | "onDidRegisterRuntime">,
  extensions: Pick<typeof vscode.extensions, "all" | "onDidChange">,
  outputChannel?: vscode.LogOutputChannel
): vscode.Disposable {
  let disposed = false;
  registeredLanguages.clear();

  const register = (languageId: string) => {
    if (disposed) {
      return;
    }
    const isNew = !hasPositronRuntime(languageId);
    registeredLanguages.add(languageId);
    if (isNew) {
      runtimeLanguagesEmitter.fire();
    }
  };

  // the contributions are read synchronously, so they are known right away
  contributedLanguages = contributedRuntimeLanguages(extensions.all);
  const extensionsListener = extensions.onDidChange(() => {
    const before = positronRuntimeLanguages();
    contributedLanguages = contributedRuntimeLanguages(extensions.all);
    if (!sameLanguages(before, positronRuntimeLanguages())) {
      runtimeLanguagesEmitter.fire();
    }
  });

  runtime.getRegisteredRuntimes().then(
    (runtimes) => runtimes.forEach((metadata) => register(metadata.languageId)),
    (error) => outputChannel?.error(`Failed to get registered runtimes: ${error}`)
  );
  const runtimeListener = runtime.onDidRegisterRuntime((metadata) => register(metadata.languageId));

  return new vscode.Disposable(() => {
    disposed = true;
    extensionsListener.dispose();
    runtimeListener.dispose();
    contributedLanguages = new Set<string>();
    registeredLanguages.clear();
  });
}

function sameLanguages(a: string[], b: string[]): boolean {
  const set = new Set(a);
  return a.length === b.length && b.every((language) => set.has(language));
}

/**
 * Whether Positron has a runtime for the language, so its cells can run in
 * the console.
 */
export function hasPositronRuntime(language: string): boolean {
  return contributedLanguages.has(language) || registeredLanguages.has(language);
}

function positronRuntimeLanguages(): string[] {
  return [...new Set([...contributedLanguages, ...registeredLanguages])];
}

/** Cell languages always handed to a Positron runtime of the same language. */
const kPositronRuntimeLanguages: ReadonlySet<string> = new Set(["julia", "python", "csharp", "r"]);

/** The language ggsql registers its runtime under. */
const kGgsqlLanguage = "ggsql";

/**
 * Cell languages that no runtime runs, but whose cells run as code in another
 * language's runtime, as knitr's engines do: an `{Rcpp}` cell is compiled in R
 * with `Rcpp::sourceCpp()`. Positron calls these hosted cell languages. They
 * run only in knitr documents, the only ones where render runs them.
 */
const kHostedCellLanguages: ReadonlyMap<string, { hostLanguage: string; toHostCode: (code: string) => string; }> = new Map([
  ["Rcpp", { hostLanguage: "r", toHostCode: rcppWithSourceCpp }],
]);

/**
 * The language of the Positron runtime that runs `language` cells, or
 * undefined when Positron runs none.
 *
 * A `{sql}` cell runs in ggsql, as Positron does with inline output. Not in a
 * document rendered with knitr, which runs `{sql}` cells with DBI against the
 * R connection the chunk names: ggsql would query another database than the
 * one the document renders from.
 *
 * A hosted cell (e.g. `{Rcpp}`) runs in its host language's runtime, but only
 * in a knitr document: no other engine runs it at render.
 */
export function positronRuntimeLanguage(
  language: string,
  knitr: boolean,
  hasRuntime: (language: string) => boolean = hasPositronRuntime
): string | undefined {
  if (language === "sql" && !knitr && hasRuntime(kGgsqlLanguage)) {
    return kGgsqlLanguage;
  }
  const hosted = kHostedCellLanguages.get(language);
  if (hosted) {
    return knitr ? hosted.hostLanguage : undefined;
  }
  if (kPositronRuntimeLanguages.has(language) || hasRuntime(language)) {
    return language;
  }
  return undefined;
}

/**
 * The command through which Positron explains why a cell cannot be run, e.g.
 * that a `{sql}` cell in a knitr document runs at render time. Takes
 * `(documentUri: Uri, cellLanguage: string)`, shows Positron's own message,
 * and answers whether it had anything to say.
 */
export const kHostExplainUnrunnableCellCommand = "_quartoHostExplainUnrunnableCell";

/**
 * Have Positron explain why a `language` cell in `document` cannot be run.
 * Answers whether it did. The command is probed for on each call, because
 * Positron can register it after this extension activates.
 */
export async function hostExplainUnrunnableCell(
  language: string,
  document: vscode.TextDocument,
  outputChannel?: vscode.LogOutputChannel
): Promise<boolean> {
  // `false` keeps the underscore-prefixed id we are looking for
  const all = await vscode.commands.getCommands(false);
  if (!all.includes(kHostExplainUnrunnableCellCommand)) {
    return false;
  }
  try {
    const explained = await vscode.commands.executeCommand<unknown>(
      kHostExplainUnrunnableCellCommand,
      document.uri,
      language
    );
    outputChannel?.debug(
      `[CellFeatures] The host ${explained === true ? "explained" : "had nothing to say about"} ` +
      `the unrunnable ${language} cell.`
    );
    return explained === true;
  } catch (err) {
    outputChannel?.warn(`${kHostExplainUnrunnableCellCommand} failed for ${language}: ${err}`);
    return false;
  }
}

// for each session seen by `sessionKey`, by session id: how many times it
// has restarted or exited, and the listener that counts them
const watchedSessions = new Map<string, { generation: number; listener?: vscode.Disposable; }>();

/**
 * Identifies `session`, and changes when it restarts: its id and the number
 * of times it has restarted or exited since it was first seen here, e.g.
 * `python-1a2b3c#1`.
 */
function sessionKey(session: positron.BaseLanguageRuntimeSession): string {
  const sessionId = session.metadata.sessionId;
  let watched = watchedSessions.get(sessionId);
  if (watched === undefined) {
    const entry: { generation: number; listener?: vscode.Disposable; } = { generation: 0 };
    entry.listener = session.onDidChangeRuntimeState?.((state) => {
      // compared as strings: the `positron` module is types only
      if (["restarting", "exited"].includes(String(state))) {
        entry.generation++;
      }
    });
    watchedSessions.set(sessionId, entry);
    watched = entry;
    void forgetDeletedSessions(sessionId);
  }
  return `${sessionId}#${watched.generation}`;
}

/**
 * Stops watching the sessions that are no longer active (other than
 * `keep`). A session leaves the active sessions only when it is deleted, not
 * when it exits, and its id is not used again.
 */
async function forgetDeletedSessions(keep: string) {
  const runtime = tryAcquirePositronApi()?.runtime;
  if (runtime === undefined) {
    return;
  }
  try {
    const active = new Set((await runtime.getActiveSessions()).map((session) => session.metadata.sessionId));
    for (const [sessionId, watched] of watchedSessions) {
      if (sessionId !== keep && !active.has(sessionId)) {
        watched.listener?.dispose();
        watchedSessions.delete(sessionId);
      }
    }
  } catch {
    // keep watching them: the next new session tries again
  }
}

/**
 * Identifies the console session that `runtimeLanguage` code runs in, and
 * changes when that session restarts. Undefined when there is no such session
 * yet, or when several could be the one.
 */
async function consoleSessionKey(runtimeLanguage: string): Promise<string | undefined> {
  const runtime = tryAcquirePositronApi()?.runtime;
  if (runtime === undefined) {
    return undefined;
  }
  try {
    const isConsoleFor = (session?: positron.BaseLanguageRuntimeSession) =>
      session?.runtimeMetadata.languageId === runtimeLanguage &&
      String(session.metadata.sessionMode) === "console";

    let session = await runtime.getForegroundSession();
    if (!isConsoleFor(session)) {
      const candidates = (await runtime.getActiveSessions()).filter(isConsoleFor);
      session = candidates.length === 1 ? candidates[0] : undefined;
    }
    return session && sessionKey(session);
  } catch {
    return undefined;
  }
}

/**
 * Identifies the session that the cells of `document` run in with inline
 * output, and changes when that session restarts. Positron runs them in a
 * notebook session of the document's uri. Undefined when the document has no
 * such session yet.
 */
async function inlineSessionKey(document: vscode.TextDocument): Promise<string | undefined> {
  const runtime = tryAcquirePositronApi()?.runtime;
  if (runtime === undefined) {
    return undefined;
  }
  try {
    const session = await runtime.getNotebookSession(document.uri);
    return session && sessionKey(session);
  } catch {
    return undefined;
  }
}

/**
 * The code that runs a `language` cell in its runtime: for a hosted cell
 * language such as Rcpp, the host language code that runs it; otherwise the
 * cell's own code.
 */
export function positronCellCodeForRuntime(language: string, code: string): string {
  return kHostedCellLanguages.get(language)?.toHostCode(code) ?? code;
}

/**
 * The command through which Positron lists the hosted cell languages (e.g.
 * `rcpp`) it runs with inline output: it runs such a cell as a whole, as host
 * language code, in the host language's session. Takes no arguments and
 * answers the lower-cased fence languages. Positron builds without it send a
 * cell to a runtime of the cell's own language, and there is none for these.
 */
export const kHostHostedCellLanguagesCommand = "_quartoHostedCellLanguages";

/**
 * The languages that Positron's hosted cell languages command answered, once
 * it answered a list. The list does not change while Positron runs.
 */
let hostedCellLanguages: string[] | undefined;

/** Forgets the hosted cell languages that Positron answered, for tests. */
export function resetHostedCellLanguages() {
  hostedCellLanguages = undefined;
}

/**
 * Whether Positron runs `language` cells with inline output, though no runtime
 * of that language exists, because it runs them as code in a host language.
 * Until the command answers a list, it is probed for on each call, because
 * Positron can register it after this extension activates.
 */
export async function hostRunsHostedCellsInline(
  language: string,
  outputChannel?: vscode.LogOutputChannel
): Promise<boolean> {
  if (hostedCellLanguages === undefined) {
    // `false` keeps the underscore-prefixed id we are looking for
    const all = await vscode.commands.getCommands(false);
    if (!all.includes(kHostHostedCellLanguagesCommand)) {
      return false;
    }
    try {
      const languages = await vscode.commands.executeCommand<unknown>(kHostHostedCellLanguagesCommand);
      if (!Array.isArray(languages)) {
        return false;
      }
      hostedCellLanguages = languages;
    } catch (err) {
      outputChannel?.warn(`${kHostHostedCellLanguagesCommand} failed: ${err}`);
      return false;
    }
  }
  return hostedCellLanguages.includes(language.toLowerCase());
}

// Grouping cells for a bulk run and submitting them to the console must
// agree on when Python runs in R.
function usesReticulate(language: string, document: vscode.TextDocument, engine: MarkdownEngine): boolean {
  return language === "python" &&
    isKnitrDocument(document, engine) &&
    vscode.workspace.getConfiguration("quarto").get("cells.useReticulate", true);
}

/**
 * Cell executor that runs `language` cells in the Positron console of
 * `runtimeLanguage`. The two differ for e.g. a `{sql}` cell run in ggsql;
 * everything that addresses a console uses the runtime language.
 */
function positronRuntimeExecutor(
  language: string,
  runtimeLanguage: string,
  document: vscode.TextDocument,
  engine: MarkdownEngine,
  outputChannel?: vscode.LogOutputChannel
): CellExecutor {
  return {
    execute: async (blocks: string[], editorUri?: vscode.Uri, executionMetadata?: Record<string, unknown>[], options?: CellExecuteOptions): Promise<void> => {
      const runtime = tryAcquirePositronApi()?.runtime;

      if (runtime === undefined) {
        // Can't do anything without a runtime
        return;
      }

      let executionLanguage = runtimeLanguage;
      if (usesReticulate(language, document, engine)) {
        executionLanguage = "r";
        blocks = blocks.map(pythonWithReticulate);
      } else {
        blocks = blocks.map((block) => positronCellCodeForRuntime(language, block));
      }

      // Our callback executes each block sequentially
      const callback = async () => {
        for (let i = 0; i < blocks.length; i++) {
          const metadata = executionMetadata?.[i];

          // Track whether the runtime itself reported the failure. A
          // failure of the running code (a runtime error or syntax
          // error in the cell), an interrupt, or the session exiting are
          // all delivered through the execution observer's `onFailed`
          // callback before `executeCode` rejects. These are already
          // surfaced in the console, so we don't want to surface them
          // again. A rejection *without* `onFailed` having fired means
          // the code couldn't be submitted to the runtime at all (e.g.
          // no runtime is registered for the language), which is a
          // genuine problem worth reporting.
          let runtimeFailure = false;

          try {
            await runtime.executeCode(
              executionLanguage, // The language ID
              blocks[i],  // The code string to execute
              false,      // Whether to focus the console
              true,       // Whether to allow incomplete code to run
              undefined,  // The execution mode
              undefined,  // The error behavior
              { // An execution observer
                onFailed: (error) => {
                  runtimeFailure = true;
                  options?.onFailed?.(error);
                }
              },
              undefined,  // The specific session ID in which to execute
              editorUri,  // The document URI
              metadata
            );
          } catch (err) {
            const message = err instanceof Error ? err.message : JSON.stringify(err);

            if (!runtimeFailure) {
              // The code couldn't be submitted to the runtime. Log it
              // and let it propagate so the user finds out.
              outputChannel?.error(`Failed to execute ${executionLanguage} cell: ${message}`);
              throw err;
            }

            // The executed code raised an error (or was interrupted).
            // It's already reported in the console, so log it for the
            // record but don't let it propagate to the command handler,
            // which would surface it again as a notification popup.
            // https://github.com/posit-dev/positron/issues/9845
            outputChannel?.debug(`Error executing ${executionLanguage} cell: ${message}`);

            // Stop executing any subsequent blocks since one failed.
            break;
          }
        }
      };

      await ExecuteQueue.instance.add(executionLanguage, callback);
    },
    executeSilently: async (code: string, editorUri?: vscode.Uri): Promise<SilentExecutionResult> => {
      const runtime = tryAcquirePositronApi()?.runtime;
      if (runtime === undefined) {
        throw new Error("The Positron runtime API is not available.");
      }

      const result: SilentExecutionResult = { stderr: "" };
      // in the same queue as cell code, so that it runs before the cells
      // that are run after it
      await ExecuteQueue.instance.add(runtimeLanguage, async () => {
        try {
          await runtime.executeCode(
            runtimeLanguage,
            code,
            false,      // Whether to focus the console
            true,       // Whether to allow incomplete code to run
            // Neither the code nor its output is shown, or stored in history.
            "silent" as positron.RuntimeCodeExecutionMode,
            undefined,  // The error behavior
            {
              onError: (message) => { result.stderr += message; },
              onFailed: (error) => { result.error = error; }
            },
            undefined,  // The specific session ID in which to execute
            editorUri   // The document URI
          );
        } catch (err) {
          // as in `execute`: a rejection without `onFailed` having fired
          // means the code could not be submitted to the runtime
          if (result.error === undefined) {
            const message = err instanceof Error ? err.message : JSON.stringify(err);
            outputChannel?.error(`Failed to execute ${runtimeLanguage} code silently: ${message}`);
            throw err;
          }
        }
      });
      return result;
    },
    executeSelection: async (): Promise<void> => {
      await vscode.commands.executeCommand('workbench.action.positronConsole.executeCode', { languageId: runtimeLanguage });
    },
    executeAtPosition: async (uri: Uri, position: Position): Promise<Position> => {
      try {
        return await vscode.commands.executeCommand(
          'positron.executeCodeFromPosition',
          runtimeLanguage,
          uri,
          position
        ) as Position;
      } catch {
        // an error can happen, we think, if the statementRangeProvider errors
        console.error('error when using `positron.executeCodeFromPosition`');
      }
      return position;
    },
    executeInlineCells: async (documentUri: vscode.Uri, cellRanges: Range[], executionMetadata?: Record<string, unknown>[]): Promise<void> => {
      const runtime = tryAcquirePositronApi()?.runtime;

      if (runtime === undefined) {
        // Can't do anything without a runtime
        return;
      }

      await runtime.executeInlineCell(documentUri, cellRanges, executionMetadata);
    }
  };
}

export function positronExtensionHost(outputChannel?: vscode.LogOutputChannel): ExtensionHost {
  return {
    // supported executable languages (we delegate to the default for langugaes
    // w/o runtimes so we support all languages), plus any language with a
    // Positron runtime, and sql when ggsql runs it in this document; knitr-only
    // languages (e.g. Rcpp) only in knitr documents
    executableLanguages: (_visualMode: boolean, document: vscode.TextDocument, engine: MarkdownEngine) => {
      const knitr = isKnitrDocument(document, engine);
      const languages = new Set([...executableLanguages(), ...positronRuntimeLanguages()]);
      if (positronRuntimeLanguage("sql", knitr)) {
        languages.add("sql");
      }
      return [...languages].filter((language) => knitr || !isKnitrOnlyLanguage(language));
    },

    // the runtime that runs a cell language, so that e.g. {sql} and {ggsql}
    // cells run together
    cellRuntimeLanguage: (language: string, document: vscode.TextDocument, engine: MarkdownEngine) =>
      usesReticulate(language, document, engine)
        ? "r"
        : positronRuntimeLanguage(language, isKnitrDocument(document, engine)),

    cellSessionKey: (runtimeLanguage: string, document: vscode.TextDocument, inline: boolean) =>
      inline ? inlineSessionKey(document) : consoleSessionKey(runtimeLanguage),

    // e.g. an {Rcpp} cell run together with {r} cells is compiled in R
    cellCodeForRuntime: (language: string, code: string, document: vscode.TextDocument, engine: MarkdownEngine) =>
      usesReticulate(language, document, engine)
        ? pythonWithReticulate(code)
        : positronCellCodeForRuntime(language, code),

    // let Positron say why a cell cannot be run (e.g. that it runs at render)
    explainNoExecutor: (language: string, document: vscode.TextDocument): Promise<boolean> =>
      hostExplainUnrunnableCell(language, document, outputChannel),

    cellExecutorForLanguage: async (language: string, document: vscode.TextDocument, engine: MarkdownEngine, silent?: boolean)
      : Promise<CellExecutor | undefined> => {
      // use positron api for known runtimes, any other language with a
      // Positron runtime (e.g. SAS or ggsql from an extension), sql in
      // ggsql, and hosted cell languages (Rcpp in R); delegate the rest
      const runtimeLanguage = positronRuntimeLanguage(language, isKnitrDocument(document, engine));
      if (kHostedCellLanguages.has(language) && runtimeLanguage !== undefined) {
        // The code of a hosted cell (e.g. C++ in an Rcpp cell) can't run by
        // line or statement, so it runs as a whole. Positron builds that list
        // the language run it with inline output, in the document's session
        // of the host language, where the document's other cells (e.g. {r})
        // run too; older builds have no runtime to run it in, so it runs in
        // the host language's console.
        const executor = positronRuntimeExecutor(language, runtimeLanguage, document, engine, outputChannel);
        const inline = await hostRunsHostedCellsInline(language, outputChannel);
        return {
          execute: executor.execute,
          executeInlineCells: inline ? executor.executeInlineCells : undefined,
          runsWholeCell: true,
        };
      }
      if (runtimeLanguage !== undefined) {
        return positronRuntimeExecutor(language, runtimeLanguage, document, engine, outputChannel);
      }
      return cellExecutorForLanguage(language, document, engine, silent);
    },

    registerStatementRangeProvider: (engine: MarkdownEngine): vscode.Disposable => {
      const positronApi = tryAcquirePositronApi();
      if (positronApi) {
        return positronApi.languages.registerStatementRangeProvider('quarto',
          new EmbeddedStatementRangeProvider(engine));
      }
      return new vscode.Disposable(() => { });
    },

    registerHelpTopicProvider: (engine: MarkdownEngine): vscode.Disposable => {
      const positronApi = tryAcquirePositronApi();
      if (positronApi) {
        return positronApi.languages.registerHelpTopicProvider('quarto',
          new EmbeddedHelpTopicProvider(engine));
      }
      return new vscode.Disposable(() => { });
    },

    createPreviewPanel: (
      viewType: string,
      title: string,
      preserveFocus?: boolean,
      options?: vscode.WebviewPanelOptions & vscode.WebviewOptions
    ): HostWebviewPanel => {

      // create preview panel
      // (this host is only used when the Positron API is available)
      const panel = tryAcquirePositronApi()!.window.createPreviewPanel(
        viewType,
        title,
        preserveFocus,
        {
          enableScripts: options?.enableScripts,
          enableForms: options?.enableForms,
          localResourceRoots: options?.localResourceRoots,
          portMapping: options?.portMapping
        }
      );

      // adapt to host interface
      return new PositronWebviewPanel(panel);
    }
  };
}


/**
 * Whether this version of Positron shows a stop button for preview panels.
 * Older Positron versions return panels without `stoppable` and
 * `onDidRequestStop`, even though the API types declare them.
 */
function isStoppable(panel: positron.PreviewPanel): boolean {
  return "onDidRequestStop" in panel;
}

export class PositronWebviewPanel implements HostWebviewPanel {
  constructor(private readonly panel_: positron.PreviewPanel) { }

  get webview() { return this.panel_.webview; };
  get visible() { return this.panel_.visible; };
  reveal(_viewColumn?: vscode.ViewColumn, preserveFocus?: boolean) {
    this.panel_.reveal(preserveFocus);
  }
  onDidChangeViewState = this.panel_.onDidChangeViewState;
  onDidDispose = this.panel_.onDidDispose;
  onDidRequestStop = isStoppable(this.panel_) ? this.panel_.onDidRequestStop : undefined;
  dispose() { this.panel_.dispose(); };
  setStoppable(stoppable: boolean) {
    if (isStoppable(this.panel_)) {
      this.panel_.stoppable = stoppable;
    }
  }
}

class EmbeddedStatementRangeProvider implements HostStatementRangeProvider {
  private readonly _engine: MarkdownEngine;

  constructor(
    readonly engine: MarkdownEngine,
  ) {
    this._engine = engine;
  }

  async provideStatementRange(
    document: vscode.TextDocument,
    position: vscode.Position,
    _token: vscode.CancellationToken): Promise<positron.StatementRange | undefined> {
    const vdoc = await virtualDoc(document, position, this._engine, VirtualDocStyle.Block);

    if (!vdoc) {
      return undefined;
    }

    return await withVirtualDocUri(vdoc, document.uri, "statementRange", async (uri: vscode.Uri) => {
      try {
        const result = await vscode.commands.executeCommand<positron.StatementRange>(
          "vscode.executeStatementRangeProvider",
          uri,
          adjustedPosition(vdoc.language, position)
        );
        return { range: unadjustedRange(vdoc.language, result.range), code: result.code };
      } catch (err) {
        const positronApi = tryAcquirePositronApi();

        if (!positronApi) {
          throw err;
        }

        // TODO: Remove this once `apps/vscode/package.json` bumps to `"positron": "^2026.03.0"` or higher.
        // For now we avoid aggressive bumping due to https://github.com/posit-dev/positron/issues/11321.
        // We can't use `semver.lt()` because calendar versioning isn't compatible with semver due to the
        // leading `0` in `03`. Instead, we use lexicographic string comparison and rely on the year and
        // month to be zero padded so sorting always works correctly.
        if (positronApi.version < "2026.03.0") {
          throw err;
        }

        if (err instanceof positronApi.StatementRangeSyntaxError) {
          // Rethrow syntax error with unadjusted line number, so Positron's notification will
          // jump to the correct line
          throw new positronApi.StatementRangeSyntaxError(err.line ? unadjustedLine(vdoc.language, err.line) : undefined);
        } else {
          // Rethrow unrecognized error
          throw err;
        }
      }
    });
  };
}

class EmbeddedHelpTopicProvider implements HostHelpTopicProvider {
  private readonly _engine: MarkdownEngine;

  constructor(
    readonly engine: MarkdownEngine,
  ) {
    this._engine = engine;
  }

  async provideHelpTopic(
    document: vscode.TextDocument,
    position: vscode.Position,
    _token: vscode.CancellationToken): Promise<string | undefined> {
    const vdoc = await virtualDoc(document, position, this._engine);

    if (vdoc) {
      return await withVirtualDocUri(vdoc, document.uri, "helpTopic", async (uri: vscode.Uri) => {
        return await vscode.commands.executeCommand<string>(
          "positron.executeHelpTopicProvider",
          uri,
          adjustedPosition(vdoc.language, position),
          vdoc.language
        );
      });
    } else {
      return undefined;
    }
  };
}
