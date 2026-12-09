import * as vscode from "vscode";
import * as assert from "assert";

import { codeForExecutableLanguageBlock, isExecutableLanguageBlock, languageNameFromBlock } from "quarto-core";

import { ExtensionHost } from "../host";
import { CellExecutor, SilentExecutionResult } from "../host/executors";
import { MarkdownEngine } from "../markdown/engine";
import { cellCommands } from "../providers/cell/commands";
import {
  cellExecutorWithParameters,
  forgetAllLoadedParameters,
  frontMatterParametersLines,
  knitrParametersCode,
  loadParameters,
  parametersCell
} from "../providers/cell/parameters";

function qmd(frontMatter: string[], ...cells: string[][]): string {
  return ["---", ...frontMatter, "---", "", ...cells.flatMap((cell) => [...cell, ""])].join("\n");
}

const kParameters = ["```{python}", "#| tags: [parameters]", "alpha = 0.1", "ratio = 2", "```"];
const kUse = ["```{python}", "print(alpha)", "```"];
const kOther = ["```{python}", "y = 2", "```"];

suite("Finding the parameters cell", function () {
  async function parametersCode(content: string): Promise<string | undefined> {
    const doc = await vscode.workspace.openTextDocument({ language: "quarto", content });
    return parametersCell(new MarkdownEngine().parse(doc))?.data;
  }

  test("finds the cell tagged parameters", async function () {
    assert.match(await parametersCode(qmd([], kUse, kParameters)) ?? "", /alpha = 0\.1/);
  });

  test("reads tags written as a string or among other tags", async function () {
    assert.ok(await parametersCode(qmd([], ["```{python}", "#| tags: parameters", "a = 1", "```"])));
    assert.ok(await parametersCode(qmd([], ["```{python}", "#| tags: [setup, parameters]", "a = 1", "```"])));
  });

  test("finds none without the tag", async function () {
    assert.strictEqual(await parametersCode(qmd([], kUse, ["```{python}", "#| tags: [setup]", "a = 1", "```"])), undefined);
  });
});

suite("Reading the params in a knitr document's front matter", function () {
  test("takes the params key and what is nested under it, as written", function () {
    assert.deepStrictEqual(
      frontMatterParametersLines([
        "title: Report",
        "params:",
        "  alpha: 0.1",
        "",
        "  # the day of the report",
        "  day: !expr Sys.Date()",
        "  region:",
        "    value: west",
        "",
        "# rendered with knitr",
        "engine: knitr"
      ].join("\n")),
      ["params:", "  alpha: 0.1", "", "  # the day of the report", "  day: !expr Sys.Date()", "  region:", "    value: west"]
    );
  });

  test("takes params written on one line, or last in the front matter", function () {
    assert.deepStrictEqual(frontMatterParametersLines("params: {alpha: 0.1}\nengine: knitr"), ["params: {alpha: 0.1}"]);
    assert.deepStrictEqual(frontMatterParametersLines("engine: knitr\nparams:\n  alpha: 0.1\n"), ["params:", "  alpha: 0.1"]);
  });

  test("takes a flow mapping whose closing brace is in the first column", function () {
    assert.deepStrictEqual(
      frontMatterParametersLines("params: {\n  alpha: 0.1\n}\nengine: knitr"),
      ["params: {", "  alpha: 0.1", "}"]
    );
    assert.deepStrictEqual(
      frontMatterParametersLines("params: [\n  alpha\n]\nengine: knitr"),
      ["params: [", "  alpha", "]"]
    );
  });

  test("takes params from front matter with its --- lines", function () {
    assert.deepStrictEqual(frontMatterParametersLines("---\nparams:\n  alpha: 0.1\n---"), ["params:", "  alpha: 0.1"]);
  });

  test("finds none when there are no params, or they are empty", function () {
    assert.strictEqual(frontMatterParametersLines("title: Report\nengine: knitr"), undefined);
    assert.strictEqual(frontMatterParametersLines("params: # none yet\nengine: knitr"), undefined);
    assert.strictEqual(frontMatterParametersLines("format:\n  params: 1"), undefined);
  });

  test("hands the YAML to knitr as written, in an R raw string, when knitr is installed", function () {
    assert.strictEqual(
      knitrParametersCode(["params:", "  path: \"C:\\\\data\""]),
      "if (requireNamespace(\"knitr\", quietly = TRUE)) " +
      "params <- lapply(knitr::knit_params_yaml(r\"--(params:\n  path: \"C:\\\\data\"\n)--\"), function(param) param$value)" +
      " else stop(\"Install the knitr package to load this document's params.\", call. = FALSE)\n"
    );
  });

  test("picks a raw string delimiter that the YAML does not hold", function () {
    const code = knitrParametersCode(["params:", "  text: ')--\"'"]);
    assert.ok(code.includes("r\"---(params:\n  text: ')--\"'\n)---\""), code);
  });
});

/**
 * Drives the real run commands against a fake host that records what it is
 * asked to run, one entry per call to the executor.
 */
suite("Running cells loads the parameters cell first", function () {
  // a new one for each test: the engine caches tokens by document uri and
  // version, which untitled documents opened one after another share
  let engine: MarkdownEngine;
  const kParametersCode = "alpha = 0.1\nratio = 2\n";

  interface Fake {
    host: ExtensionHost;
    ran: string[][];
    inline: number[][];
    /** `key` identifies the session; running code starts the `starts` one. */
    session: { key?: string; starts?: string; };
    /**
     * How the next call to the executor goes wrong, once: it `rejects`
     * without running the code, or runs code that `fails`.
     */
    next: { execute?: "rejects" | "fails"; };
    /** For each entry of `ran`, whether a blank line was asked for after it. */
    blankLineAfter: boolean[];
    /** The code run silently, when the host can (see `fake`). */
    ranSilently: string[];
    /** How the next silent run goes, once. */
    nextSilent: { result?: SilentExecutionResult; };
    /** The lines that `executeAtPosition` ran from. */
    atPosition: number[];
  }

  function fake(inline = false, silent = false): Fake {
    const ran: string[][] = [];
    const inlineRan: number[][] = [];
    const session: Fake["session"] = {};
    const next: Fake["next"] = {};
    const ranSilently: string[] = [];
    const blankLineAfter: boolean[] = [];
    const nextSilent: Fake["nextSilent"] = {};
    const atPosition: number[] = [];
    const executor: CellExecutor = {
      execute: async (blocks, _editorUri, _executionMetadata, options) => {
        const outcome = next.execute;
        next.execute = undefined;
        if (outcome === "rejects") {
          throw new Error("could not run the code");
        }
        ran.push(blocks);
        blankLineAfter.push(options?.blankLineAfter === true);
        session.key = session.starts ?? session.key;
        if (outcome === "fails") {
          options?.onFailed?.(new Error("the code failed"));
        }
      },
      executeAtPosition: async (_uri, position) => {
        atPosition.push(position.line);
        return position;
      },
      ...(inline ? {
        executeInlineCells: async (_uri: vscode.Uri, ranges: vscode.Range[]) => {
          inlineRan.push(ranges.map((range) => range.start.line));
        }
      } : {}),
      ...(silent ? {
        executeSilently: async (code: string) => {
          const result = nextSilent.result ?? { stderr: "" };
          nextSilent.result = undefined;
          ranSilently.push(code);
          session.key = session.starts ?? session.key;
          return result;
        }
      } : {})
    };
    const host = {
      executableLanguages: () => ["python", "r"],
      cellExecutorForLanguage: async () => executor,
      cellSessionKey: async () => session.key,
    } as unknown as ExtensionHost;
    return { host, ran, inline: inlineRan, session, next, blankLineAfter, ranSilently, nextSilent, atPosition };
  }

  async function open(content: string): Promise<vscode.TextEditor> {
    const doc = await vscode.workspace.openTextDocument({ language: "quarto", content });
    return vscode.window.showTextDocument(doc);
  }

  async function run(fakeHost: Fake, editor: vscode.TextEditor, commandId: string, line: number) {
    const command = cellCommands(fakeHost.host, engine).find((c) => c.id === commandId);
    assert.ok(command, `expected a ${commandId} command`);
    editor.selection = new vscode.Selection(line, 0, line, 0);
    await command!.execute();
  }

  /**
   * Runs `commandId` in the visual editor, from the `active`th cell of the
   * document, through the command's visual editor path with a fake editor
   * (see the same in cellCommands.test.ts). The visual editor's code of a cell
   * is `code` of that cell when given, and otherwise the cell's code.
   */
  async function runVisual(
    fakeHost: Fake,
    editor: vscode.TextEditor,
    commandId: string,
    active: number,
    code: (cellCode: string) => string = (cellCode) => cellCode
  ) {
    const command = cellCommands(fakeHost.host, engine).find((c) => c.id === commandId) as unknown as {
      doExecuteVisualMode(editor: unknown, context: unknown): Promise<void>;
    };
    assert.ok(command, `expected a ${commandId} command`);
    const cells = engine.parse(editor.document).filter(isExecutableLanguageBlock);
    const blocks = cells.map((cell, pos) => ({
      pos,
      language: languageNameFromBlock(cell),
      code: code(codeForExecutableLanguageBlock(cell)),
      active: pos === active,
    }));
    await command.doExecuteVisualMode(
      { document: editor.document, hasFocus: async () => true, activate: async () => { } },
      {
        activeLanguage: blocks[active].language,
        blocks,
        selection: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
        selectedText: "",
      }
    );
  }

  function lineOf(editor: vscode.TextEditor, text: string): number {
    const line = editor.document.getText().split("\n").indexOf(text);
    assert.ok(line >= 0, `expected a line "${text}"`);
    return line;
  }

  /** The range of the cell that has a line `text`. */
  function cellRange(editor: vscode.TextEditor, text: string): vscode.Range {
    const line = lineOf(editor, text);
    const cell = engine.parse(editor.document).find((token) =>
      isExecutableLanguageBlock(token) && token.range.start.line <= line && line <= token.range.end.line);
    assert.ok(cell, `expected a cell with a line "${text}"`);
    return new vscode.Range(
      cell!.range.start.line, cell!.range.start.character,
      cell!.range.end.line, cell!.range.end.character
    );
  }

  setup(function () {
    engine = new MarkdownEngine();
    forgetAllLoadedParameters();
  });

  teardown(async function () {
    await vscode.workspace.getConfiguration("quarto").update("cells.autoLoadParameters", undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  });

  test("runs the parameters before another cell, once", async function () {
    const host = fake();
    const editor = await open(qmd(["jupyter: python3"], kParameters, kUse, kOther));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(alpha)"));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "y = 2"));
    assert.deepStrictEqual(host.ran, [[kParametersCode], ["print(alpha)\n"], ["y = 2\n"]]);
  });

  test("does not run the parameters before a cell above them, which they can need", async function () {
    const host = fake();
    const editor = await open(qmd(["jupyter: python3"], kOther, kParameters, kUse));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "y = 2"));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(alpha)"));
    assert.deepStrictEqual(host.ran, [["y = 2\n"], [kParametersCode], ["print(alpha)\n"]]);
  });

  test("does not run the parameters before a piece of a cell above them", async function () {
    const host = fake();
    const editor = await open(qmd(["jupyter: python3"], kOther, kParameters, kUse));
    const executor = await cellExecutorWithParameters(host.host, "python", editor.document, engine);
    await executor!.execute(["y = 2"], undefined, undefined, { partOfCell: cellRange(editor, "y = 2") });
    assert.deepStrictEqual(host.ran, [["y = 2"]]);
  });

  test("Run Cells Above from above the parameters cell does not run it", async function () {
    const host = fake();
    const editor = await open(qmd(["jupyter: python3"], kOther, ["```{python}", "z = 3", "```"], kParameters, kUse));
    await run(host, editor, "quarto.runCellsAbove", lineOf(editor, "z = 3"));
    assert.deepStrictEqual(host.ran, [["y = 2\n"]]);
  });

  test("runs them again once the parameters cell is edited", async function () {
    const host = fake();
    const editor = await open(qmd(["jupyter: python3"], kParameters, kUse));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(alpha)"));
    const line = lineOf(editor, "alpha = 0.1");
    await editor.edit((edit) => edit.replace(new vscode.Range(line, 0, line, 11), "alpha = 0.5"));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(alpha)"));
    assert.deepStrictEqual(host.ran, [
      [kParametersCode], ["print(alpha)\n"],
      ["alpha = 0.5\nratio = 2\n"], ["print(alpha)\n"]
    ]);
  });

  test("runs them again in a new session", async function () {
    const host = fake();
    host.session.key = "one";
    const editor = await open(qmd(["jupyter: python3"], kParameters, kUse));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(alpha)"));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(alpha)"));
    host.session.key = "two";
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(alpha)"));
    assert.deepStrictEqual(host.ran, [
      [kParametersCode], ["print(alpha)\n"],
      ["print(alpha)\n"],
      [kParametersCode], ["print(alpha)\n"]
    ]);
  });

  test("running the parameters cell itself runs it once, and counts", async function () {
    const host = fake();
    const editor = await open(qmd(["jupyter: python3"], kParameters, kUse));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "alpha = 0.1"));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(alpha)"));
    assert.deepStrictEqual(host.ran, [[kParametersCode], ["print(alpha)\n"]]);
  });

  test("an edited parameters cell that is run by hand is not run again", async function () {
    const host = fake();
    const editor = await open(qmd(["jupyter: python3"], kParameters, kUse));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(alpha)"));
    const line = lineOf(editor, "alpha = 0.1");
    await editor.edit((edit) => edit.replace(new vscode.Range(line, 0, line, 11), "alpha = 0.5"));
    await run(host, editor, "quarto.runCurrentCell", line);
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(alpha)"));
    assert.deepStrictEqual(host.ran, [
      [kParametersCode], ["print(alpha)\n"],
      ["alpha = 0.5\nratio = 2\n"],
      ["print(alpha)\n"]
    ]);
  });

  test("running the parameters cell in a session that it starts counts", async function () {
    const host = fake();
    const editor = await open(qmd(["jupyter: python3"], kParameters, kUse));
    const executor = await cellExecutorWithParameters(host.host, "python", editor.document, engine);
    // no session until something runs
    host.session.starts = "started";
    await executor!.execute([kParametersCode]);
    await executor!.execute(["print(alpha)\n"]);
    assert.deepStrictEqual(host.ran, [[kParametersCode], ["print(alpha)\n"]]);
  });

  test("runs them again in a session started after the first one is gone", async function () {
    const host = fake();
    const editor = await open(qmd(["jupyter: python3"], kParameters, kUse));
    // no session until something runs
    host.session.starts = "first";
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(alpha)"));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(alpha)"));
    // the session is shut down, and the next run starts another
    host.session.key = undefined;
    host.session.starts = "second";
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(alpha)"));
    assert.deepStrictEqual(host.ran, [
      [kParametersCode], ["print(alpha)\n"],
      ["print(alpha)\n"],
      [kParametersCode], ["print(alpha)\n"]
    ]);
  });

  test("runs the parameters on the next run when running them was rejected", async function () {
    const host = fake();
    const editor = await open(qmd(["jupyter: python3"], kParameters, kUse));
    const executor = await cellExecutorWithParameters(host.host, "python", editor.document, engine);
    host.next.execute = "rejects";
    await assert.rejects(executor!.execute(["print(alpha)\n"]), /could not run the code/);
    assert.deepStrictEqual(host.ran, []);
    await executor!.execute(["print(alpha)\n"]);
    await executor!.execute(["print(alpha)\n"]);
    assert.deepStrictEqual(host.ran, [[kParametersCode], ["print(alpha)\n"], ["print(alpha)\n"]]);
  });

  test("runs the parameters on the next run when their code failed", async function () {
    const host = fake();
    const editor = await open(qmd(["jupyter: python3"], kParameters, kUse));
    const executor = await cellExecutorWithParameters(host.host, "python", editor.document, engine);
    host.next.execute = "fails";
    await executor!.execute(["print(alpha)\n"]);
    await executor!.execute(["print(alpha)\n"]);
    await executor!.execute(["print(alpha)\n"]);
    assert.deepStrictEqual(host.ran, [
      [kParametersCode], ["print(alpha)\n"],
      [kParametersCode], ["print(alpha)\n"],
      ["print(alpha)\n"]
    ]);
  });

  test("in a knitr document, defines params on the next run when defining them was rejected", async function () {
    const host = fake();
    const editor = await open(qmd(["engine: knitr", "params:", "  alpha: 0.1"], ["```{r}", "print(params$alpha)", "```"]));
    const executor = await cellExecutorWithParameters(host.host, "r", editor.document, engine);
    host.next.execute = "rejects";
    await assert.rejects(executor!.execute(["print(params$alpha)\n"]), /could not run the code/);
    await executor!.execute(["print(params$alpha)\n"]);
    assert.deepStrictEqual(host.ran, [
      [knitrParametersCode(["params:", "  alpha: 0.1"])],
      ["print(params$alpha)\n"]
    ]);
  });

  test("Run All Cells does not run the parameters twice", async function () {
    const host = fake();
    const editor = await open(qmd(["jupyter: python3"], kParameters, kUse));
    await run(host, editor, "quarto.runAllCells", 0);
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(alpha)"));
    assert.deepStrictEqual(host.ran, [[kParametersCode, "print(alpha)\n"], ["print(alpha)\n"]]);
  });

  test("Run Cells Below from under the parameters cell runs it first", async function () {
    const host = fake();
    const editor = await open(qmd(["jupyter: python3"], kParameters, kUse, kOther));
    await run(host, editor, "quarto.runCellsBelow", lineOf(editor, "print(alpha)"));
    assert.deepStrictEqual(host.ran, [[kParametersCode], ["y = 2\n"]]);
  });

  test("with inline output, the parameters cell runs inline ahead of the cell, once", async function () {
    const host = fake(true);
    const editor = await open(qmd(["jupyter: python3"], kParameters, kUse));
    const executor = await cellExecutorWithParameters(host.host, "python", editor.document, engine);
    const useLine = lineOf(editor, "print(alpha)");
    const useRange = new vscode.Range(useLine - 1, 0, useLine + 1, 3);
    await executor!.executeInlineCells!(editor.document.uri, [useRange]);
    await executor!.executeInlineCells!(editor.document.uri, [useRange]);
    const parametersLine = lineOf(editor, "#| tags: [parameters]") - 1;
    assert.deepStrictEqual(host.inline, [[parametersLine, useLine - 1], [useLine - 1]]);
    assert.deepStrictEqual(host.ran, []);
  });

  test("with inline output, a cell above the parameters cell runs inline alone, and does not load them", async function () {
    const host = fake(true);
    const editor = await open(qmd(["jupyter: python3"], kOther, kParameters, kUse));
    const executor = await cellExecutorWithParameters(host.host, "python", editor.document, engine);
    const otherRange = cellRange(editor, "y = 2");
    const useRange = cellRange(editor, "print(alpha)");
    await executor!.executeInlineCells!(editor.document.uri, [otherRange]);
    await executor!.executeInlineCells!(editor.document.uri, [useRange]);
    const parametersLine = cellRange(editor, "alpha = 0.1").start.line;
    assert.deepStrictEqual(host.inline, [[otherRange.start.line], [parametersLine, useRange.start.line]]);
  });

  test("in the visual editor, Run All Cells runs the parameters once, though their code differs at the end", async function () {
    const host = fake();
    const editor = await open(qmd(["jupyter: python3"], kParameters, kUse));
    await runVisual(host, editor, "quarto.runAllCells", 0, (code) => code + "\n");
    await runVisual(host, editor, "quarto.runCurrentCell", 1);
    assert.deepStrictEqual(host.ran, [[kParametersCode + "\n", "print(alpha)\n\n"], ["print(alpha)\n"]]);
  });

  test("in the visual editor, Run Cell and Run Cells Above from above the parameters cell do not run them", async function () {
    const host = fake();
    const editor = await open(qmd(["jupyter: python3"], kOther, ["```{python}", "z = 3", "```"], kParameters, kUse));
    await runVisual(host, editor, "quarto.runCurrentCell", 0);
    await runVisual(host, editor, "quarto.runCellsAbove", 1);
    await runVisual(host, editor, "quarto.runCurrentCell", 3);
    assert.deepStrictEqual(host.ran, [["y = 2\n"], ["y = 2\n"], [kParametersCode], ["print(alpha)\n"]]);
  });

  test("running a statement of a visual editor cell loads the parameters only below them", async function () {
    const host = fake();
    const editor = await open(qmd(["jupyter: python3"], kOther, kParameters, kUse));
    const executor = await cellExecutorWithParameters(host.host, "python", editor.document, engine);
    // a virtual document's uri; the source editor's selection, below the
    // parameters cell, is not where the visual editor runs
    const vdoc = vscode.Uri.parse("untitled:vdoc.py");
    const below = lineOf(editor, "print(alpha)");
    editor.selection = new vscode.Selection(below, 0, below, 0);
    await executor!.executeAtPosition!(vdoc, new vscode.Position(0, 0), cellRange(editor, "y = 2"));
    await executor!.executeAtPosition!(vdoc, new vscode.Position(1, 0), cellRange(editor, "alpha = 0.1"));
    assert.deepStrictEqual(host.ran, []);
    await executor!.executeAtPosition!(vdoc, new vscode.Position(2, 0), cellRange(editor, "print(alpha)"));
    assert.deepStrictEqual(host.ran, [[kParametersCode]]);
    assert.deepStrictEqual(host.atPosition, [0, 1, 2]);
  });

  test("with inline output, the parameters cell runs inline ahead of a cell right after it", async function () {
    const host = fake(true);
    // no blank line between the parameters cell and the next cell
    const editor = await open(["---", "jupyter: python3", "---", "", ...kParameters, ...kUse, ""].join("\n"));
    const executor = await cellExecutorWithParameters(host.host, "python", editor.document, engine);
    const parametersRange = cellRange(editor, "alpha = 0.1");
    const useRange = cellRange(editor, "print(alpha)");
    await executor!.executeInlineCells!(editor.document.uri, [useRange]);
    assert.deepStrictEqual(host.inline, [[parametersRange.start.line, useRange.start.line]]);
  });

  test("with inline output, the parameters cell runs inline again once the session restarts", async function () {
    const host = fake(true);
    const editor = await open(qmd(["jupyter: python3"], kParameters, kUse));
    const executor = await cellExecutorWithParameters(host.host, "python", editor.document, engine);
    const useLine = lineOf(editor, "print(alpha)");
    const useRange = new vscode.Range(useLine - 1, 0, useLine + 1, 3);
    const parametersLine = lineOf(editor, "#| tags: [parameters]") - 1;
    host.session.key = "inline#0";
    await executor!.executeInlineCells!(editor.document.uri, [useRange]);
    await executor!.executeInlineCells!(editor.document.uri, [useRange]);
    host.session.key = "inline#1";
    await executor!.executeInlineCells!(editor.document.uri, [useRange]);
    await executor!.executeInlineCells!(editor.document.uri, [useRange]);
    assert.deepStrictEqual(host.inline, [
      [parametersLine, useLine - 1], [useLine - 1],
      [parametersLine, useLine - 1], [useLine - 1]
    ]);
  });

  test("Load Parameters runs the parameters cell again, though it counts as loaded", async function () {
    const host = fake();
    const editor = await open(qmd(["jupyter: python3"], kParameters, kUse));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(alpha)"));
    // the session restarts, which the host cannot tell (as in VS Code)
    await run(host, editor, "quarto.loadParameters", lineOf(editor, "print(alpha)"));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(alpha)"));
    assert.deepStrictEqual(host.ran, [
      [kParametersCode], ["print(alpha)\n"],
      [kParametersCode],
      ["print(alpha)\n"]
    ]);
  });

  test("Load Parameters works with the setting off, and runs nothing without parameters", async function () {
    await vscode.workspace.getConfiguration("quarto").update("cells.autoLoadParameters", false, vscode.ConfigurationTarget.Global);
    const host = fake();
    const editor = await open(qmd(["jupyter: python3"], kParameters, kUse));
    await run(host, editor, "quarto.loadParameters", 0);
    assert.deepStrictEqual(host.ran, [[kParametersCode]]);

    const none = await open(qmd(["jupyter: python3"], kUse));
    assert.strictEqual(await loadParameters(host.host, none.document, engine), "none");
    assert.deepStrictEqual(host.ran, [[kParametersCode]]);
  });

  test("Load Parameters says which cells can't run when nothing runs them, not that there are no parameters", async function () {
    const host = { ...fake().host, cellExecutorForLanguage: async () => undefined } as ExtensionHost;
    const jupyter = await open(qmd(["jupyter: python3"], kParameters, kUse));
    assert.deepStrictEqual(await loadParameters(host, jupyter.document, engine), { noExecutor: "python" });
    const knitr = await open(qmd(["engine: knitr", "params:", "  alpha: 0.1"], ["```{r}", "params", "```"]));
    assert.deepStrictEqual(await loadParameters(host, knitr.document, engine), { noExecutor: "r" });
    const none = await open(qmd(["engine: knitr"], ["```{r}", "params", "```"]));
    assert.strictEqual(await loadParameters(host, none.document, engine), "none");
  });

  test("in a knitr document, Load Parameters defines params again", async function () {
    const host = fake();
    const editor = await open(qmd(
      ["engine: knitr", "params:", "  alpha: 0.1"],
      ["```{r}", "print(params$alpha)", "```"]
    ));
    const code = knitrParametersCode(["params:", "  alpha: 0.1"]);
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(params$alpha)"));
    await run(host, editor, "quarto.loadParameters", 0);
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(params$alpha)"));
    assert.deepStrictEqual(host.ran, [
      [code], ["print(params$alpha)\n"],
      [code],
      ["print(params$alpha)\n"]
    ]);
  });

  test("running a line of the parameters cell does not run the whole cell", async function () {
    const host = fake();
    const editor = await open(qmd(["jupyter: python3"], kParameters, kUse));
    const executor = await cellExecutorWithParameters(host.host, "python", editor.document, engine);
    await executor!.execute(["ratio = 2"], undefined, undefined, { partOfCell: cellRange(editor, "alpha = 0.1") });
    assert.deepStrictEqual(host.ran, [["ratio = 2"]]);
  });

  test("runs the parameters before a cell whose code is text of the parameters cell", async function () {
    const host = fake();
    const editor = await open(qmd(["jupyter: python3"], kParameters, ["```{python}", "alpha", "```"]));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "alpha"));
    assert.deepStrictEqual(host.ran, [[kParametersCode], ["alpha\n"]]);
  });

  test("runs the parameters before a piece of another cell that is text of the parameters cell", async function () {
    const host = fake();
    const editor = await open(qmd(["jupyter: python3"], kParameters, kUse));
    const executor = await cellExecutorWithParameters(host.host, "python", editor.document, engine);
    await executor!.execute(["alpha"], undefined, undefined, { partOfCell: cellRange(editor, "print(alpha)") });
    assert.deepStrictEqual(host.ran, [[kParametersCode], ["alpha"]]);
  });

  test("leaves a knitr document alone", async function () {
    const host = fake();
    const editor = await open(qmd(["engine: knitr"], kParameters, kUse));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(alpha)"));
    assert.deepStrictEqual(host.ran, [["print(alpha)\n"]]);
  });

  const kKnitrFrontMatter = ["engine: knitr", "params:", "  alpha: 0.1"];
  const kKnitrParametersCode = knitrParametersCode(["params:", "  alpha: 0.1"]);
  const kUseR = ["```{r}", "print(params$alpha)", "```"];

  test("in a knitr document, defines params before an R cell, once", async function () {
    const host = fake();
    const editor = await open(qmd(kKnitrFrontMatter, kUseR, ["```{r}", "z <- 3", "```"]));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(params$alpha)"));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "z <- 3"));
    assert.deepStrictEqual(host.ran, [[kKnitrParametersCode], ["print(params$alpha)\n"], ["z <- 3\n"]]);
    // the code that defines params is set apart from the cell's in the console
    assert.deepStrictEqual(host.blankLineAfter, [true, false, false]);
  });

  /** Records the warnings shown while `body` runs. */
  async function warningsDuring(body: () => Promise<void>): Promise<string[]> {
    const warnings: string[] = [];
    const original = vscode.window.showWarningMessage;
    (vscode.window as { showWarningMessage: unknown; }).showWarningMessage = async (message: string) => {
      warnings.push(message);
      return undefined;
    };
    try {
      await body();
    } finally {
      (vscode.window as { showWarningMessage: unknown; }).showWarningMessage = original;
    }
    return warnings;
  }

  test("in a knitr document, defines params silently where the host can, once", async function () {
    const host = fake(false, true);
    const editor = await open(qmd(kKnitrFrontMatter, kUseR, ["```{r}", "z <- 3", "```"]));
    const warnings = await warningsDuring(async () => {
      await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(params$alpha)"));
      await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "z <- 3"));
    });
    assert.deepStrictEqual(host.ranSilently, [kKnitrParametersCode]);
    assert.deepStrictEqual(host.ran, [["print(params$alpha)\n"], ["z <- 3\n"]]);
    assert.deepStrictEqual(warnings, []);
  });

  test("in a knitr document, says why defining params silently failed, and tries again on the next run", async function () {
    const host = fake(false, true);
    const editor = await open(qmd(kKnitrFrontMatter, kUseR));
    host.nextSilent.result = {
      error: new Error("Install the knitr package to load this document's params."),
      stderr: ""
    };
    const warnings = await warningsDuring(async () => {
      await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(params$alpha)"));
      await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(params$alpha)"));
      await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(params$alpha)"));
    });
    assert.deepStrictEqual(host.ranSilently, [kKnitrParametersCode, kKnitrParametersCode]);
    assert.deepStrictEqual(warnings, [
      "Could not load this document's params: Install the knitr package to load this document's params."
    ]);
  });

  test("in a knitr document, shows what defining params silently wrote to standard error, and counts them as loaded", async function () {
    const host = fake(false, true);
    const editor = await open(qmd(kKnitrFrontMatter, kUseR));
    host.nextSilent.result = { stderr: "Warning message:\nNAs introduced by coercion\n" };
    const warnings = await warningsDuring(async () => {
      await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(params$alpha)"));
      await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(params$alpha)"));
    });
    assert.deepStrictEqual(host.ranSilently, [kKnitrParametersCode]);
    assert.deepStrictEqual(warnings, ["Loading this document's params: Warning message:\nNAs introduced by coercion"]);
  });

  test("in a knitr document, defines params again once they are edited", async function () {
    const host = fake();
    const editor = await open(qmd(kKnitrFrontMatter, kUseR));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(params$alpha)"));
    const line = lineOf(editor, "  alpha: 0.1");
    await editor.edit((edit) => edit.replace(new vscode.Range(line, 0, line, 12), "  alpha: 0.5"));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(params$alpha)"));
    assert.deepStrictEqual(host.ran, [
      [kKnitrParametersCode],
      ["print(params$alpha)\n"],
      [knitrParametersCode(["params:", "  alpha: 0.5"])],
      ["print(params$alpha)\n"]
    ]);
  });

  test("in a knitr document, defines params before a cell that only prints them", async function () {
    const host = fake();
    const editor = await open(qmd(kKnitrFrontMatter, ["```{r}", "params", "```"]));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "params"));
    assert.deepStrictEqual(host.ran, [[kKnitrParametersCode], ["params\n"]]);
  });

  test("in a knitr document, hands params that are R expressions to knitr as written", async function () {
    const host = fake();
    const editor = await open(qmd(["engine: knitr", "params:", "  day: !expr Sys.Date()"], ["```{r}", "params", "```"]));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "params"));
    assert.deepStrictEqual(host.ran, [[knitrParametersCode(["params:", "  day: !expr Sys.Date()"])], ["params\n"]]);
  });

  test("in a knitr document, defines params written as a flow mapping that the YAML parser rejects", async function () {
    const host = fake();
    // knitr reads this, but the extension's YAML parser rejects the `}` in
    // the first column
    const frontMatter = ["params: {", "  alpha: 0.1", "}", "engine: knitr"];
    const editor = await open(qmd(frontMatter, kUseR));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(params$alpha)"));
    assert.deepStrictEqual(host.ran, [[knitrParametersCode(["params: {", "  alpha: 0.1", "}"])], ["print(params$alpha)\n"]]);
  });

  test("Run All Cells in a knitr document with an !expr param defines params first, once", async function () {
    const host = fake();
    const editor = await open(qmd(
      ["title: Report", "engine: knitr", "params:", "  alpha: 0.1", "  run_date: !expr Sys.Date()", "format: html"],
      kUseR,
      ["```{r}", "print(params$run_date)", "```"]
    ));
    await run(host, editor, "quarto.runAllCells", 0);
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(params$run_date)"));
    assert.deepStrictEqual(host.ran, [
      [knitrParametersCode(["params:", "  alpha: 0.1", "  run_date: !expr Sys.Date()"])],
      ["print(params$alpha)\n", "print(params$run_date)\n"],
      ["print(params$run_date)\n"]
    ]);
  });

  test("in a knitr document, does not define params before a cell in another language", async function () {
    const host = fake();
    const editor = await open(qmd(kKnitrFrontMatter, kUse));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(alpha)"));
    assert.deepStrictEqual(host.ran, [["print(alpha)\n"]]);
  });

  test("in a knitr document with inline output, runs the cell alone", async function () {
    const host = fake(true);
    const editor = await open(qmd(kKnitrFrontMatter, kUseR));
    const executor = await cellExecutorWithParameters(host.host, "r", editor.document, engine);
    const useLine = lineOf(editor, "print(params$alpha)");
    await executor!.executeInlineCells!(editor.document.uri, [new vscode.Range(useLine - 1, 0, useLine + 1, 3)]);
    assert.deepStrictEqual(host.inline, [[useLine - 1]]);
    assert.deepStrictEqual(host.ran, []);
  });

  test("does not read front matter params in a Jupyter document", async function () {
    const host = fake();
    const editor = await open(qmd(["jupyter: ir", "params:", "  alpha: 0.1"], kUseR));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(params$alpha)"));
    assert.deepStrictEqual(host.ran, [["print(params$alpha)\n"]]);
  });

  test("does not read an !expr front matter param in a Jupyter document", async function () {
    const host = fake();
    const editor = await open(qmd(["engine: jupyter", "params:", "  run_date: !expr Sys.Date()"], kUseR));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(params$alpha)"));
    assert.deepStrictEqual(host.ran, [["print(params$alpha)\n"]]);
  });

  test("leaves a parameters cell with eval: false alone", async function () {
    const host = fake();
    const editor = await open(qmd(
      ["jupyter: python3"],
      ["```{python}", "#| tags: [parameters]", "#| eval: false", "alpha = 0.1", "```"],
      kUse
    ));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(alpha)"));
    assert.deepStrictEqual(host.ran, [["print(alpha)\n"]]);
  });

  test("does not run python parameters before a cell in another language", async function () {
    const host = fake();
    const editor = await open(qmd(["jupyter: python3"], kParameters, ["```{r}", "z <- 3", "```"]));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "z <- 3"));
    assert.deepStrictEqual(host.ran, [["z <- 3\n"]]);
  });

  test("does nothing when the setting is off", async function () {
    await vscode.workspace.getConfiguration("quarto").update("cells.autoLoadParameters", false, vscode.ConfigurationTarget.Global);
    const host = fake();
    const editor = await open(qmd(["jupyter: python3"], kParameters, kUse));
    await run(host, editor, "quarto.runCurrentCell", lineOf(editor, "print(alpha)"));
    assert.deepStrictEqual(host.ran, [["print(alpha)\n"]]);

    const knitrEditor = await open(qmd(kKnitrFrontMatter, kUseR));
    await run(host, knitrEditor, "quarto.runCurrentCell", lineOf(knitrEditor, "print(params$alpha)"));
    assert.deepStrictEqual(host.ran, [["print(alpha)\n"], ["print(params$alpha)\n"]]);
  });
});
