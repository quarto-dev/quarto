/*
 * main.ts
 *
 * Copyright (C) 2022-2026 by Posit Software, PBC
 */

import * as vscode from "vscode";
import * as path from "path";
import { tryAcquirePositronApi } from "@posit-dev/positron";
import { MarkdownEngine } from "./markdown/engine";
import { kQuartoDocSelector } from "./core/doc";
import { activateLsp, deactivate as deactivateLsp } from "./lsp/client";
import { activateEmbeddedDiagnostics, type EmbeddedDiagnosticsService } from "./providers/diagnostics";
import { cellCommands } from "./providers/cell/commands";
import { forgetLoadedParameters } from "./providers/cell/parameters";
import { reflowCommands } from "./providers/cell/reflow";
import { quartoCellExecuteCodeLensProvider } from "./providers/cell/codelens";
import { activateQuartoAssistPanel } from "./providers/assist/panel";
import { activatePreview } from "./providers/preview/preview";
import { activateRender } from "./providers/render";
import { activateConvert } from "./providers/convert";
import { activateStatusBar } from "./providers/statusbar";
import { walkthroughCommands } from "./providers/walkthrough";
import { activateLuaTypes } from "./providers/lua-types";
import { activateCreate } from "./providers/create/create";
import { activateEditor } from "./providers/editor/editor";
import { activateCopyFiles } from "./providers/copyfiles";
import { activateZotero } from "./providers/zotero/zotero";
import { extensionHost } from "./host";
import { detectCellFeatureOwnership } from "./host/cell-features";
import { setVdocTempFileLogger } from "./vdoc/vdoc-tempfile";
import { isInlineOutputEnabled, kInlineOutputEnabledSetting, kInlineOutputEnabledSettingDeprecated, resetHostedCellLanguages, trackRuntimeLanguages } from "./host/positron";
import { initQuartoContext, getSourceDescription } from "quarto-core";
import { configuredQuartoPath } from "./core/quarto";
import { activateDenoConfig } from "./providers/deno-config";
import { textFormattingCommands } from "./providers/text-format";
import { newDocumentCommands } from "./providers/newdoc";
import { insertCommands } from "./providers/insert";
import { registerOutlineConfigListener, symbolsCommands } from "./providers/symbols";
import { activateDiagram } from "./providers/diagram/diagram";
import { activateCodeFormatting } from "./providers/format";
import { activateContinueCellOptionsOnEnter } from "./providers/cell/options-enter";
import { activateBackgroundHighlighter } from "./providers/background";
import { activateYamlLinks } from "./providers/yaml-links";
import { activateYamlFilepathCompletions } from "./providers/yaml-filepath-completions";
import { activateContextKeySetter } from "./providers/context-keys";
import { activateDivBracketDecorations } from "./providers/div-brackets";
import { CommandManager } from "./core/command";
import { createQuartoExtensionApi, QuartoExtensionApi } from "./api";
import { activateNotebookExport, NotebookExportService } from "./providers/notebook-export";

let embeddedDiagnosticsService: EmbeddedDiagnosticsService | undefined;
let notebookExportService: NotebookExportService | undefined;

/**
 * Entry point for the entire extension! This initializes the LSP, quartoContext, extension host, and more...
 */
export async function activate(context: vscode.ExtensionContext): Promise<QuartoExtensionApi> {
  // create output channel for extension logs and lsp client logs
  const outputChannel = vscode.window.createOutputChannel("Quarto", { log: true });
  setVdocTempFileLogger(outputChannel);

  outputChannel.info("Activating Quarto extension.");

  // create extension host
  const host = extensionHost(outputChannel);

  // track the languages with a Positron runtime (a no-op elsewhere)
  context.subscriptions.push(trackRuntimeLanguages(outputChannel));

  // does the host own language features for code cells?
  context.subscriptions.push(await detectCellFeatureOwnership(outputChannel));

  // create markdown engine
  const engine = new MarkdownEngine();

  // commands
  const commands = cellCommands(host, engine);
  // a document's parameters cell runs again once the document is reopened
  context.subscriptions.push(
    vscode.workspace.onDidCloseTextDocument((document) => forgetLoadedParameters(document.uri))
  );

  // get quarto context (some features conditional on it)
  // Create a logger function for verbose discovery output
  const discoveryLogger = (msg: string) => outputChannel.info(msg);

  outputChannel.info("Searching for Quarto CLI...");
  const quartoPathResult = await configuredQuartoPath(discoveryLogger);
  const workspaceFolder = vscode.workspace.workspaceFolders?.length
    ? vscode.workspace.workspaceFolders[0].uri.fsPath
    : undefined;
  const quartoContext = initQuartoContext(
    quartoPathResult?.path,
    workspaceFolder,
    // Look for quarto in the app root; this is where Positron installs it
    [path.join(vscode.env.appRoot, "quarto", "bin")],
    vscode.window.showWarningMessage,
    { logger: discoveryLogger, source: quartoPathResult?.source }
  );

  // Log the final discovery result
  if (quartoContext.available) {
    const sourceDescription = getSourceDescription(quartoContext.source);
    outputChannel.info(`Using Quarto ${quartoContext.version} from ${quartoContext.binPath}${sourceDescription}`);
  } else {
    outputChannel.info("Quarto CLI not found. Some features will be unavailable.");
  }
  if (quartoContext.available) {

    // enable commands conditional on quarto installation
    vscode.commands.executeCommand(
      "setContext",
      "quartoAvailable",
      true
    );

    // ensure quarto is on the path
    context.environmentVariableCollection.prepend(
      "PATH",
      quartoContext.binPath + path.delimiter
    );

    // status bar
    activateStatusBar(quartoContext);

    // lua types (not awaited: the workspace search can be slow, and the
    // rest of activation does not depend on it)
    activateLuaTypes(context, quartoContext).catch((error) => {
      outputChannel.error(`Could not set up Lua types: ${error}`);
    });

    // deno config
    activateDenoConfig(context, engine);

    // embedded diagnostics
    embeddedDiagnosticsService = activateEmbeddedDiagnostics(engine, outputChannel);
    context.subscriptions.push(embeddedDiagnosticsService);

    // lsp (started lazily on first use, not at activation)
    const lspClient = activateLsp(context, quartoContext, engine, outputChannel);

    // restore outline expansion after the LSP re-registers symbols on config change
    registerOutlineConfigListener(context);

    // provide visual editor
    const editorCommands = activateEditor(context, host, quartoContext, lspClient.lspRequest, engine);
    commands.push(...editorCommands);

    // zotero
    const zoteroCommands = await activateZotero(context, lspClient, outputChannel);
    commands.push(...zoteroCommands);

    // assist panel
    const assistCommands = activateQuartoAssistPanel(context, engine);
    commands.push(...assistCommands);
  }
  // walkthough
  commands.push(...walkthroughCommands(host, quartoContext));

  // provide render
  const renderCommands = activateRender(quartoContext, engine);
  commands.push(...renderCommands);

  // provide convert (convert between .qmd and .ipynb)
  const convertCommands = activateConvert(quartoContext, engine, outputChannel);
  commands.push(...convertCommands);

  // provide preview
  const previewCommands = activatePreview(context, host, quartoContext, engine);
  commands.push(...previewCommands);

  // provide create
  const createCommands = await activateCreate(context, quartoContext);
  commands.push(...createCommands);

  commands.push(...textFormattingCommands());

  commands.push(...newDocumentCommands());

  commands.push(...insertCommands(engine));

  commands.push(...symbolsCommands());

  commands.push(...activateDiagram(context, host, engine));

  commands.push(...activateCodeFormatting(engine));

  commands.push(...reflowCommands(engine));
  commands.push(...activateContinueCellOptionsOnEnter(context, engine));

  // lets tests stub Positron's hosted cell languages command per test
  if (context.extensionMode === vscode.ExtensionMode.Test) {
    commands.push({ id: "quarto.test_resetHostedCellLanguages", execute: resetHostedCellLanguages });
  }

  // provide code lens (conditionally in Positron based on inline output setting)
  const isPositron = tryAcquirePositronApi();
  if (isPositron) {
    // In Positron, only show code lens when inline output is disabled
    let codeLensDisposable: vscode.Disposable | undefined;

    const updateCodeLens = () => {
      const inlineOutputEnabled = isInlineOutputEnabled();

      if (inlineOutputEnabled && codeLensDisposable) {
        // Dispose existing code lens when inline output is enabled
        codeLensDisposable.dispose();
        codeLensDisposable = undefined;
      } else if (!inlineOutputEnabled && !codeLensDisposable) {
        // Register code lens when inline output is disabled
        codeLensDisposable = vscode.languages.registerCodeLensProvider(
          kQuartoDocSelector,
          quartoCellExecuteCodeLensProvider(host, engine)
        );
        context.subscriptions.push(codeLensDisposable);
      }
    };

    // Initial setup
    updateCodeLens();

    // Listen for setting changes
    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (
          e.affectsConfiguration(kInlineOutputEnabledSetting) ||
          e.affectsConfiguration(kInlineOutputEnabledSettingDeprecated)
        ) {
          updateCodeLens();
        }
      })
    );
  } else {
    // In VS Code, always register the code lens
    vscode.languages.registerCodeLensProvider(
      kQuartoDocSelector,
      quartoCellExecuteCodeLensProvider(host, engine)
    );
  }

  // provide file copy/drop handling
  activateCopyFiles(context);

  // background highlighter
  activateBackgroundHighlighter(context, engine);

  // yaml document links
  activateYamlLinks(context);

  // yaml filepath completions
  activateYamlFilepathCompletions(context);

  // context setter
  activateContextKeySetter(context, engine);

  // div bracket decorations
  activateDivBracketDecorations(context);

  // notebook export (conditionally in Positron)
  notebookExportService = activateNotebookExport(quartoContext, outputChannel);
  if (notebookExportService) {
    context.subscriptions.push(notebookExportService);
  }

  // commands
  const commandManager = new CommandManager();
  for (const cmd of commands) {
    commandManager.register(cmd);
  }
  context.subscriptions.push(commandManager);

  // Register configuration change listener for Quarto path settings
  registerQuartoPathConfigListener(context, outputChannel);

  outputChannel.info("Activated Quarto extension.");

  // Return the public API for other extensions to use
  return createQuartoExtensionApi(quartoContext);
}

/**
 * Register a listener for changes to Quarto path settings that require a restart
 */
function registerQuartoPathConfigListener(context: vscode.ExtensionContext, outputChannel: vscode.LogOutputChannel) {
  // Check if we're in Positron
  const isPositron = tryAcquirePositronApi();

  // List of settings that require restart when changed
  const quartoPathSettings = [
    "quarto.path",
    "quarto.usePipQuarto",
  ];
  const positronPathSettings = [
    "quarto.useBundledQuartoInPositron"
  ];

  // Listen for configuration changes
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(event => {
      // Check if any of our path settings changed
      const requiresRestart = quartoPathSettings.some(setting => event.affectsConfiguration(setting));
      const requiresPositronRestart = isPositron && positronPathSettings.some(setting => event.affectsConfiguration(setting));

      if (requiresRestart || requiresPositronRestart) {
        outputChannel.info(`Quarto path settings changed, restart required: ${quartoPathSettings.filter(setting =>
          event.affectsConfiguration(setting)).join(", ")}`);

        // Prompt user to restart
        vscode.window.showInformationMessage(
          "Quarto path settings have changed. Please reload the window for changes to take effect.",
          "Reload Window"
        ).then(selection => {
          if (selection === "Reload Window") {
            vscode.commands.executeCommand("workbench.action.reloadWindow");
          }
        });
      }
    })
  );
}

export async function deactivate() {
  await embeddedDiagnosticsService?.deactivate();
  await notebookExportService?.deactivate();
  return deactivateLsp();
}
