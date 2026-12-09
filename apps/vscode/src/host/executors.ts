/*
 * vscode-executors.ts
 *
 * Copyright (C) 2022-2026 by Posit Software, PBC
 */

import { Uri, commands, window, extensions, Extension, Range } from "vscode";

import semver from "semver";
import { TextDocument } from "vscode";
import { MarkdownEngine } from "../markdown/engine";
import { documentFrontMatter } from "../markdown/document";
import { isExecutableLanguageBlockOf } from "quarto-core";
import { workspace } from "vscode";
import { JupyterKernelspec } from "core";
import { Position } from "vscode";

export interface CellExecuteOptions {
  // the range in the document of the cell that the blocks are a piece of,
  // when a line, statement or selection of a cell is run rather than the cell
  partOfCell?: Range;
  // the ranges in the document of the cells that the blocks are, when they
  // are whole cells and the caller knows where they are
  cellRanges?: Range[];
  // called when the code was run and failed (it raised an error, was
  // interrupted, or its session exited), by hosts that can tell: Positron
  // can, VS Code cannot. Not called when the code could not be run at all,
  // for which `execute` rejects.
  onFailed?: (error: Error) => void;
  // enter a blank line in the console after the code, which sets code that
  // is not in the document (e.g. what defines a knitr document's `params`)
  // apart from the cell that runs next. Only the VS Code R executor does:
  // the others either don't show such code or have no console of lines.
  blankLineAfter?: boolean;
}

export interface SilentExecutionResult {
  // set when the code was run and failed (it raised an error, was
  // interrupted, or its session exited)
  error?: Error;
  // what the code wrote to standard error, e.g. R messages and warnings
  stderr: string;
}

export interface CellExecutor {
  execute: (
    blocks: string[],
    editorUri?: Uri,
    executionMetadata?: Record<string, unknown>[],
    options?: CellExecuteOptions
  ) => Promise<void>;
  executeSelection?: () => Promise<void>;
  // `partOfCell` is the range in the document of the cell that `pos` is in,
  // when `uri` is not the document's (e.g. a virtual document of a visual
  // editor cell)
  executeAtPosition?: (uri: Uri, pos: Position, partOfCell?: Range) => Promise<Position>;
  executeInlineCells?: (documentUri: Uri, cellRanges: Range[], executionMetadata?: Record<string, unknown>[]) => Promise<void>;
  // runs code that is not in the document (e.g. what defines a knitr
  // document's `params`) without showing the code or its output in the
  // console, or adding it to the history, by hosts that can: Positron can,
  // VS Code cannot. As the user sees nothing of it, the result says how it
  // went. Rejects when the code could not be run at all.
  executeSilently?: (code: string, editorUri?: Uri) => Promise<SilentExecutionResult>;
  // the cell can only run as a whole (e.g. C++ in an Rcpp cell), so running
  // the current line, statement or selection runs the whole cell instead
  runsWholeCell?: boolean;
}

export function executableLanguages() {
  return kCellExecutors.map((executor) => executor.language);
}

// Cell languages that only knitr runs, through one of its engines (e.g. an
// `{Rcpp}` cell, compiled by knitr's Rcpp engine). Quarto runs them only when
// it renders a knitr document, so they run interactively only there too.
const kKnitrOnlyLanguages: ReadonlySet<string> = new Set(["Rcpp"]);

export function isKnitrOnlyLanguage(language: string) {
  return kKnitrOnlyLanguages.has(language);
}

// This function is always used by the `defaultExtensionHost`, and is used
// by the `hooksExtensionHost` as a backup. Please see `hooksExtensionHost`
// how executors are retrieved in Positron.
export async function cellExecutorForLanguage(
  language: string,
  document: TextDocument,
  engine: MarkdownEngine,
  silent?: boolean
): Promise<CellExecutor | undefined> {
  const executor = findExecutor(language, document, engine);
  if (executor) {
    if (await ensureRequiredExtension(language, document, engine, silent)) {
      return executor;
    }
  }
}

interface VSCodeCellExecutor extends CellExecutor {
  language: string;
  requiredExtensionName?: string;
  requiredExtension?: string[];
  requiredVersion?: string;
}

const jupyterCellExecutor = (language: string): VSCodeCellExecutor => ({
  language,
  requiredExtension: ["ms-toolsai.jupyter"],
  requiredExtensionName: "Jupyter",
  requiredVersion: "2021.8.0",
  execute: async (blocks: string[]) => {
    // if there is a cell magic then we need to execute cell-by-cell
    const hasMagic = blocks.find((block) => !!block.match(/^\s*%%\w+\s/));
    if (hasMagic) {
      for (const block of blocks) {
        await commands.executeCommand(
          "jupyter.execSelectionInteractive",
          block
        );
      }
    } else {
      const code = blocks.join("\n");
      await commands.executeCommand("jupyter.execSelectionInteractive", code);
    }
  },
});

const pythonCellExecutor = jupyterCellExecutor("python");

const stataCellExecutor = jupyterCellExecutor("stata");

const rCellExecutor: VSCodeCellExecutor = {
  language: "r",
  requiredExtension: ["REditorSupport.r", "Ikuyadeu.r"],
  requiredExtensionName: "R",
  requiredVersion: "2.4.0",
  execute: async (blocks, _editorUri, _executionMetadata, options) => {
    const code = blocks.join("\n").trim();
    await commands.executeCommand("r.runSelection", options?.blankLineAfter ? `${code}\n` : code);
  },
  executeSelection: async () => {
    await commands.executeCommand("r.runSelection");
  },
};

const reticulateCellExecutor: VSCodeCellExecutor = {
  language: "python",
  requiredExtension: ["REditorSupport.r", "Ikuyadeu.r"],
  requiredExtensionName: "R",
  requiredVersion: "2.4.0",
  execute: async (blocks: string[]) => {
    const code = blocks.join("\n").trim();
    const pythonCode = pythonWithReticulate(code);
    await commands.executeCommand("r.runSelection", pythonCode);
  },
};

const rcppCellExecutor: VSCodeCellExecutor = {
  language: "Rcpp",
  requiredExtension: ["REditorSupport.r", "Ikuyadeu.r"],
  requiredExtensionName: "R",
  requiredVersion: "2.4.0",
  runsWholeCell: true,
  execute: async (blocks: string[]) => {
    for (const block of blocks) {
      await commands.executeCommand("r.runSelection", rcppWithSourceCpp(block));
    }
  },
};

const juliaCellExecutor: VSCodeCellExecutor = {
  language: "julia",
  requiredExtension: ["julialang.language-julia", "ntluong95.positron-julia"],
  requiredExtensionName: "Julia",
  requiredVersion: "1.4.0",
  execute: async (blocks: string[], editorUri?: Uri) => {
    const extension = extensions.getExtension("julialang.language-julia");
    if (extension) {
      if (!extension.isActive) {
        await extension.activate();
      }
      extension.exports.executeInREPL(blocks.join("\n"), {
        filename: editorUri ? editorUri.fsPath : "code",
      });
    } else {
      window.showErrorMessage("Unable to execute code in Julia REPL");
    }
  },
};

const csharpCellExecutor: VSCodeCellExecutor = {
  language: "csharp",
  requiredExtension: ["ms-dotnettools.dotnet-interactive-vscode"],
  requiredExtensionName: "Polyglot Notebooks",
  requiredVersion: "1.0.55", // Adjust minimum version as needed
  execute: async (blocks: string[], _editorUri?: Uri) => {
    const extension = extensions.getExtension("ms-dotnettools.dotnet-interactive-vscode");
    if (extension) {
      if (!extension.isActive) {
        await extension.activate();
      }

      await jupyterCellExecutor("csharp").execute(blocks);
    } else {
      window.showErrorMessage("Unable to execute code - Polyglot Notebooks extension not found");
    }
  }
};

const bashCellExecutor: VSCodeCellExecutor = {
  language: "bash",
  execute: async (blocks: string[]) => {
    // todo: this should probably check that the terminal isn't an interactive terminal for languages
    // other than R as well...
    const terminal = window.activeTerminal && window.activeTerminal?.name !== 'R Interactive' ?
      window.activeTerminal : window.createTerminal();

    terminal.show();
    terminal.sendText(blocks.join("\n"));
  },
};

const shCellExecutor = { ...bashCellExecutor, language: "sh" };

const shellCellExecutor = { ...bashCellExecutor, language: "shell" };

const kCellExecutors = [
  pythonCellExecutor,
  stataCellExecutor,
  rCellExecutor,
  rcppCellExecutor,
  juliaCellExecutor,
  bashCellExecutor,
  shCellExecutor,
  shellCellExecutor,
  csharpCellExecutor
];

function findExecutor(
  language: string,
  document: TextDocument,
  engine: MarkdownEngine
): VSCodeCellExecutor | undefined {
  // if its a knitr document then we return reticulate for python
  if (
    language === reticulateCellExecutor.language &&
    isKnitrDocument(document, engine) &&
    workspace.getConfiguration("quarto").get("cells.useReticulate", true)
  ) {
    return reticulateCellExecutor;
  } else if (isKnitrOnlyLanguage(language) && !isKnitrDocument(document, engine)) {
    return undefined;
  } else {
    return kCellExecutors.find((x) => x.language === language);
  }
}

export function isDenoDocument(
  document: TextDocument,
  engine: MarkdownEngine
) {
  // check for explicit declarations of various kinds
  const frontMatter = documentFrontMatter(engine, document);
  const jupyterOption = frontMatter["jupyter"];
  const engineOption = frontMatter["engine"];

  // jupyter options
  if (jupyterOption) {
    if (jupyterOption === "deno") {
      return true;
    } else if (typeof (jupyterOption) === "object") {
      const kernelspec = (jupyterOption as Record<string, unknown>)["kernelspec"];
      if (typeof (kernelspec) === "object") {
        return (kernelspec as JupyterKernelspec).name === "deno";
      }
    } else {
      return false;
    }
  }

  // another explicit declaration of engine that isn't jupyter
  if (engineOption && engineOption !== "jupyter") {
    return false;
  }

  // if there are typescript language blocks then this is deno
  const tokens = engine.parse(document);
  return !!tokens.find(isExecutableLanguageBlockOf("typescript"));
}

export function isKnitrDocument(
  document: TextDocument,
  engine: MarkdownEngine
) {
  // check for explicit declarations of various kinds
  const frontMatter = documentFrontMatter(engine, document);

  // engine option
  const engineOption = frontMatter["engine"];
  if (engineOption === "knitr") {
    return true;
  } else if (engineOption !== undefined) {
    return false;
  }

  // knitr options
  if (frontMatter["knitr"] !== undefined) {
    return true;
  }

  // jupyter options
  if (frontMatter["jupyter"] !== undefined) {
    return false;
  }

  // if there are R language blocks then this is knitr
  const tokens = engine.parse(document);
  return !!tokens.find(isExecutableLanguageBlockOf("r"));
}

export function pythonWithReticulate(code: string) {
  return `reticulate::repl_python(quiet = TRUE, input = r"--(${code})--")`;
}

// An R raw string that holds `text` as it is, e.g. `r"--(text)--"`. The
// delimiter gets as many dashes as it takes not to occur in the text.
export function rRawString(text: string) {
  let dashes = "--";
  while (text.includes(`)${dashes}"`)) {
    dashes += "-";
  }
  return `r"${dashes}(${text})${dashes}"`;
}

// knitr's Rcpp engine compiles a cell with `Rcpp::sourceCpp(code = ...)`, so
// running the cell interactively does the same in R. The code goes in an R
// raw string; C++ raw strings use the same `)--"` syntax, which the raw
// string's delimiter avoids.
export function rcppWithSourceCpp(code: string) {
  return `Rcpp::sourceCpp(code = ${rRawString(code)})`;
}

// ensure language extension is loaded (if required)
export async function ensureRequiredExtension(
  language: string,
  document: TextDocument,
  engine: MarkdownEngine,
  silent?: boolean
): Promise<boolean> {
  const executor = findExecutor(language, document, engine);
  if (executor?.requiredExtension) {
    // validate the extension
    if (!validateRequiredExtension(executor, silent)) {
      return false;
    } else {
      // activate the extension if necessary
      const extension = extensions.getExtension(executor.requiredExtension[0]);
      if (extension) {
        if (!extension.isActive) {
          await extension.activate();
        }
        return true;
      } else {
        return false;
      }
    }
  } else {
    return true;
  }
}

function validateRequiredExtension(
  executor: VSCodeCellExecutor,
  silent = false
) {
  if (executor.requiredExtension) {
    const extensionName = executor.requiredExtensionName;
    let extension: Extension<unknown> | undefined;
    for (const reqExtension of executor.requiredExtension) {
      extension = extensions.getExtension(reqExtension);
      if (extension) {
        break;
      }
    }
    if (extension) {
      if (executor?.requiredVersion) {
        const version = (extension.packageJSON.version || "0.0.0") as string;
        if (semver.gte(version, executor.requiredVersion)) {
          return true;
        } else {
          if (!silent) {
            window.showWarningMessage(
              `Executing ${executor.language} cells requires v${executor.requiredVersion} of the ${extensionName} extension.`
            );
          }
          return false;
        }
      } else {
        return true;
      }
    } else {
      if (!silent) {
        window.showWarningMessage(
          `Executing ${executor.language} cells requires the ${extensionName} extension.`
        );
      }
      return false;
    }
  } else {
    return true;
  }
}
