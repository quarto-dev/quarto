import * as vscode from "vscode";
import * as assert from "assert";

import { ExtensionHost } from "../host";
import { CellExecutor } from "../host/executors";
import { MarkdownEngine } from "../markdown/engine";
import { cellCommands } from "../providers/cell/commands";

/**
 * Drives the real run commands (`providers/cell/commands.ts`) against a fake
 * host that runs python and cannot run sql, recording what it is asked to run
 * and what it is asked to explain.
 */
suite("Run commands on a cell that cannot run", function () {
  const engine = new MarkdownEngine();

  const kQmd = [
    "---",
    "title: test",
    "---",
    "",
    "```{python}",
    "x = 1",
    "```",
    "",
    "```{sql}",
    "select 1",
    "```",
    "",
    "```{python}",
    "y = 2",
    "```",
    "",
  ].join("\n");
  const kFirstPythonLine = 5;
  const kSqlLine = 9;

  interface Recorded {
    ran: string[];
    explained: string[];
  }

  function fakeHost(explains: boolean, recorded: Recorded): ExtensionHost {
    const executor: CellExecutor = {
      execute: async (blocks: string[]) => { recorded.ran.push(...blocks); },
    };
    return {
      executableLanguages: () => ["python"],
      cellExecutorForLanguage: async (language: string) =>
        language === "python" ? executor : undefined,
      explainNoExecutor: async (language: string) => {
        recorded.explained.push(language);
        return explains;
      },
    } as unknown as ExtensionHost;
  }

  async function run(commandId: string, line: number, explains = true): Promise<Recorded> {
    const recorded: Recorded = { ran: [], explained: [] };
    const command = cellCommands(fakeHost(explains, recorded), engine)
      .find((c) => c.id === commandId);
    assert.ok(command, `expected a ${commandId} command`);

    const doc = await vscode.workspace.openTextDocument({ language: "quarto", content: kQmd });
    const editor = await vscode.window.showTextDocument(doc);
    editor.selection = new vscode.Selection(line, 0, line, 0);

    await command!.execute();
    return recorded;
  }

  teardown(async function () {
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  });

  test("Run Cell asks the host to explain a sql cell", async function () {
    const recorded = await run("quarto.runCurrentCell", kSqlLine);
    assert.deepStrictEqual(recorded.explained, ["sql"]);
    assert.deepStrictEqual(recorded.ran, []);
  });

  test("a host with nothing to say leaves Run Cell silent", async function () {
    const recorded = await run("quarto.runCurrentCell", kSqlLine, false);
    assert.deepStrictEqual(recorded.explained, ["sql"]);
    assert.deepStrictEqual(recorded.ran, []);
  });

  test("Run Cell on a cell that runs does not ask", async function () {
    const recorded = await run("quarto.runCurrentCell", kFirstPythonLine);
    assert.deepStrictEqual(recorded.explained, []);
    assert.strictEqual(recorded.ran.length, 1);
    assert.ok(recorded.ran[0].includes("x = 1"));
  });

  test("Run Next Cell from a sql cell runs the next cell that runs, without asking", async function () {
    const recorded = await run("quarto.runNextCell", kSqlLine);
    assert.deepStrictEqual(recorded.explained, []);
    assert.strictEqual(recorded.ran.length, 1);
    assert.ok(recorded.ran[0].includes("y = 2"));
  });

  test("Run Previous Cell from a sql cell runs the previous cell that runs, without asking", async function () {
    const recorded = await run("quarto.runPreviousCell", kSqlLine);
    assert.deepStrictEqual(recorded.explained, []);
    assert.strictEqual(recorded.ran.length, 1);
    assert.ok(recorded.ran[0].includes("x = 1"));
  });
});

/**
 * Drives the multi-cell run commands against a fake host that runs python, and
 * sql and ggsql cells in one runtime (as Positron runs both in ggsql).
 */
suite("Run commands on several cells group them by runtime", function () {
  const engine = new MarkdownEngine();

  const kQmd = [
    "```{sql}",
    "--| label: q",
    "select 1",
    "```",
    "",
    "```{python}",
    "x = 1",
    "```",
    "",
    "```{ggsql}",
    "visualise x from t draw point",
    "```",
    "",
    "```{python}",
    "y = 2",
    "```",
    "",
  ].join("\n");
  const kAfterGgsql = 12;
  const kLastLine = 16;

  /** Runs `commandId` from `line`, answering which executor ran which code. */
  async function run(commandId: string, line: number, runtimes = true): Promise<Record<string, string[]>> {
    const ran: Record<string, string[]> = {};
    const executorFor = (language: string): CellExecutor => ({
      execute: async (blocks: string[]) => { (ran[language] ??= []).push(...blocks.map((b) => b.trim())); },
    });
    const host = {
      executableLanguages: () => ["python", "sql", "ggsql"],
      cellRuntimeLanguage: runtimes
        ? (language: string) => language === "sql" || language === "ggsql" ? "ggsql" : undefined
        : undefined,
      cellExecutorForLanguage: async (language: string) => executorFor(language),
    } as unknown as ExtensionHost;
    const command = cellCommands(host, engine).find((c) => c.id === commandId);
    assert.ok(command, `expected a ${commandId} command`);

    const doc = await vscode.workspace.openTextDocument({ language: "quarto", content: kQmd });
    const editor = await vscode.window.showTextDocument(doc);
    editor.selection = new vscode.Selection(line, 0, line, 0);

    await command!.execute();
    return ran;
  }

  teardown(async function () {
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  });

  test("Run All Cells runs the cells that share the first cell's runtime", async function () {
    // the sql and ggsql cells, through the first one's executor; not python
    assert.deepStrictEqual(await run("quarto.runAllCells", 0), {
      sql: ["select 1", "visualise x from t draw point"],
    });
  });

  test("Run Cells Below runs the cells below that share the first one's runtime", async function () {
    assert.deepStrictEqual(await run("quarto.runCellsBelow", 4), { python: ["x = 1", "y = 2"] });
  });

  test("Run Cells Above runs the cells above that share the nearest one's runtime", async function () {
    assert.deepStrictEqual(await run("quarto.runCellsAbove", kLastLine), { python: ["x = 1", "y = 2"] });
    assert.deepStrictEqual(await run("quarto.runCellsAbove", kAfterGgsql), {
      ggsql: ["select 1", "visualise x from t draw point"],
    });
  });

  test("without runtimes from the host, each cell language runs on its own", async function () {
    assert.deepStrictEqual(await run("quarto.runAllCells", 0, false), { sql: ["select 1"] });
  });
});

/**
 * Drives the run commands against a fake host that runs {Rcpp} cells in R, as
 * Positron does: they share the r runtime, and an {Rcpp} cell runs in R as a
 * `sourceCpp()` call.
 */
suite("Run commands on {Rcpp} cells", function () {
  const kQmd = [
    "```{Rcpp}",
    "//| label: cpp",
    "int one() { return 1; }",
    "```",
    "",
    "```{r}",
    "one()",
    "```",
    "",
  ].join("\n");
  const kCppLine = 2;
  const kLastLine = 8;

  const wrap = (code: string) => `sourceCpp(${code.trim()})`;

  /** A fake host and the `commandId` command, recording which executor ran which code in `ran`. */
  function commandFor(commandId: string, ran: Record<string, string[]>) {
    const executorFor = (language: string): CellExecutor => ({
      // like Positron's, the Rcpp executor runs its cells as sourceCpp() calls
      execute: async (blocks: string[]) => {
        (ran[language] ??= []).push(...blocks.map((b) => language === "Rcpp" ? wrap(b) : b.trim()));
      },
      runsWholeCell: language === "Rcpp" || undefined,
    });
    const host = {
      executableLanguages: () => ["r", "Rcpp"],
      cellRuntimeLanguage: (language: string) => language === "Rcpp" ? "r" : language,
      cellCodeForRuntime: (language: string, code: string) => language === "Rcpp" ? wrap(code) : code,
      cellExecutorForLanguage: async (language: string) => executorFor(language),
    } as unknown as ExtensionHost;
    // a new engine each run: the parser caches by document URI and version,
    // and untitled documents reuse their URIs
    const command = cellCommands(host, new MarkdownEngine()).find((c) => c.id === commandId);
    assert.ok(command, `expected a ${commandId} command`);
    return command!;
  }

  /** Runs `commandId` from `at` (a line or a selection) in `qmd`, answering which executor ran which code. */
  async function run(commandId: string, at: number | vscode.Selection, qmd = kQmd): Promise<Record<string, string[]>> {
    const ran: Record<string, string[]> = {};
    const command = commandFor(commandId, ran);

    const doc = await vscode.workspace.openTextDocument({ language: "quarto", content: qmd });
    const editor = await vscode.window.showTextDocument(doc);
    editor.selection = typeof at === "number" ? new vscode.Selection(at, 0, at, 0) : at;

    await command.execute();
    return ran;
  }

  /**
   * Runs `commandId` in the visual editor, from the active one of `blocks`,
   * answering which executor ran which code. The test bundle has its own copy
   * of `VisualEditorProvider`, so it can't find the extension's visual editor:
   * this calls the command's visual editor path with a fake editor instead.
   */
  async function runVisual(commandId: string, blocks: Array<{ language: string; code: string; active?: boolean; }>) {
    const ran: Record<string, string[]> = {};
    const command = commandFor(commandId, ran) as unknown as {
      doExecuteVisualMode(editor: unknown, context: unknown): Promise<void>;
    };
    // a real document: running cells reads it (e.g. for its front matter)
    const qmd = blocks.map((b) => "```{" + b.language + "}\n" + b.code.trimEnd() + "\n```\n").join("\n");
    const editor = {
      document: await vscode.workspace.openTextDocument({ language: "quarto", content: qmd }),
      hasFocus: async () => true,
      activate: async () => { },
    };
    const active = blocks.find((b) => b.active)!;
    await command.doExecuteVisualMode(editor, {
      activeLanguage: active.language,
      blocks: blocks.map((b, pos) => ({ pos, language: b.language, code: b.code, active: !!b.active })),
      selection: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
      selectedText: "",
    });
    return ran;
  }

  teardown(async function () {
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  });

  test("Run All Cells runs {Rcpp} and {r} cells together, in R", async function () {
    assert.deepStrictEqual(await run("quarto.runAllCells", 0), {
      r: ["sourceCpp(int one() { return 1; })", "one()"],
    });
  });

  test("Run Cells Above runs {Rcpp} cells above an {r} cell in R", async function () {
    assert.deepStrictEqual(await run("quarto.runCellsAbove", kLastLine), {
      r: ["sourceCpp(int one() { return 1; })", "one()"],
    });
  });

  // in the visual editor, an active {Rcpp} cell between two {r} cells: Run
  // Above and Run Below run the cells of the active cell's runtime, but not
  // the active cell itself, so they run only {r} cells
  const kVisualCppBetween = [
    { language: "r", code: "x <- 1\n" },
    { language: "Rcpp", code: "int one() { return 1; }\n", active: true },
    { language: "r", code: "one()\n" },
  ];

  test("Run Cells Above from an {Rcpp} cell in the visual editor runs the {r} cells above as R", async function () {
    assert.deepStrictEqual(await runVisual("quarto.runCellsAbove", kVisualCppBetween), {
      r: ["x <- 1"],
    });
  });

  test("Run Cells Below from an {Rcpp} cell in the visual editor runs the {r} cells below as R", async function () {
    assert.deepStrictEqual(await runVisual("quarto.runCellsBelow", kVisualCppBetween), {
      r: ["one()"],
    });
  });

  test("Run All Cells in a document of only {Rcpp} cells runs them through their own executor", async function () {
    const qmd = "```{Rcpp}\nint one() { return 1; }\n```\n\n```{Rcpp}\nint two() { return 2; }\n```\n";
    assert.deepStrictEqual(await run("quarto.runAllCells", 0, qmd), {
      // eslint-disable-next-line @typescript-eslint/naming-convention
      Rcpp: ["sourceCpp(int one() { return 1; })", "sourceCpp(int two() { return 2; })"],
    });
  });

  test("Run Current on a line of an {Rcpp} cell runs the whole cell, without its options", async function () {
    assert.deepStrictEqual(await run("quarto.runCurrent", kCppLine), {
      // eslint-disable-next-line @typescript-eslint/naming-convention
      Rcpp: ["sourceCpp(int one() { return 1; })"],
    });
  });

  // `one()` in `int one() { return 1; }`: C++ that wouldn't compile on its own
  const kCppSelection = new vscode.Selection(kCppLine, 4, kCppLine, 9);

  test("Run Current with a selection in an {Rcpp} cell runs the whole cell", async function () {
    assert.deepStrictEqual(await run("quarto.runCurrent", kCppSelection), {
      // eslint-disable-next-line @typescript-eslint/naming-convention
      Rcpp: ["sourceCpp(int one() { return 1; })"],
    });
  });

  test("Run Selection with a selection in an {Rcpp} cell runs the whole cell", async function () {
    assert.deepStrictEqual(await run("quarto.runSelection", kCppSelection), {
      // eslint-disable-next-line @typescript-eslint/naming-convention
      Rcpp: ["sourceCpp(int one() { return 1; })"],
    });
  });
});

suite("Run Current in the visual editor with a missing extension", function () {
  teardown(async function () {
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  });

  test("Run Current with a selection warns once about the missing extension", async function () {
    // a host whose julia executor needs an extension that isn't installed:
    // each lookup that isn't silent would show the warning
    let warnings = 0;
    const host = {
      executableLanguages: () => ["julia"],
      cellExecutorForLanguage: async (_language: string, _document: unknown, _engine: unknown, silent?: boolean) => {
        if (!silent) {
          warnings++;
        }
        return undefined;
      },
    } as unknown as ExtensionHost;
    const command = cellCommands(host, new MarkdownEngine()).find((c) => c.id === "quarto.runCurrent") as unknown as {
      doExecuteVisualMode(editor: unknown, context: unknown): Promise<void>;
    };
    assert.ok(command, "expected a quarto.runCurrent command");

    await command.doExecuteVisualMode(
      {
        document: { uri: vscode.Uri.parse("untitled:visual.qmd"), isUntitled: true },
        hasFocus: async () => true,
        activate: async () => { },
      },
      {
        activeLanguage: "julia",
        blocks: [{ pos: 0, language: "julia", code: "x = 1\n", active: true }],
        selection: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        selectedText: "x",
      }
    );

    assert.strictEqual(warnings, 1);
  });
});

suite("Run Current on an {Rcpp} cell that can't run", function () {
  const kJupyterQmd = [
    "---",
    "engine: jupyter",
    "---",
    "",
    "```{r}",
    "one()",
    "```",
    "",
    "```{Rcpp}",
    "int one() { return 1; }",
    "```",
    "",
  ].join("\n");
  const kKnitrQmd = kJupyterQmd.replace("engine: jupyter", "engine: knitr");
  const kCppLine = 9;

  let warnings: string[] = [];
  const showWarningMessage = vscode.window.showWarningMessage;
  setup(function () {
    warnings = [];
    (vscode.window as { showWarningMessage: unknown }).showWarningMessage = async (message: string) => {
      warnings.push(message);
      return undefined;
    };
  });
  teardown(async function () {
    (vscode.window as { showWarningMessage: unknown }).showWarningMessage = showWarningMessage;
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  });

  /** Runs Run Current on the {Rcpp} cell of `qmd` with a host that can't run it and explains when `explains`. */
  async function runCurrent(qmd: string, explains: boolean): Promise<string[]> {
    const explained: string[] = [];
    const host = {
      executableLanguages: () => ["r"],
      cellExecutorForLanguage: async () => undefined,
      explainNoExecutor: async (language: string) => {
        explained.push(language);
        return explains;
      },
    } as unknown as ExtensionHost;
    const command = cellCommands(host, new MarkdownEngine()).find((c) => c.id === "quarto.runCurrent");
    assert.ok(command, "expected a quarto.runCurrent command");

    const doc = await vscode.workspace.openTextDocument({ language: "quarto", content: qmd });
    const editor = await vscode.window.showTextDocument(doc);
    editor.selection = new vscode.Selection(kCppLine, 0, kCppLine, 0);

    await command!.execute();
    assert.deepStrictEqual(explained, ["Rcpp"]);
    return warnings;
  }

  test("in a document that isn't knitr, it says that {Rcpp} cells run only in knitr documents", async function () {
    assert.deepStrictEqual(await runCurrent(kJupyterQmd, false), [
      "Rcpp cells run only in documents that use the knitr engine.",
    ]);
  });

  test("when the host explains, it says nothing more", async function () {
    assert.deepStrictEqual(await runCurrent(kJupyterQmd, true), []);
  });

  test("in a knitr document, it says nothing about knitr", async function () {
    assert.deepStrictEqual(await runCurrent(kKnitrQmd, false), []);
  });
});
