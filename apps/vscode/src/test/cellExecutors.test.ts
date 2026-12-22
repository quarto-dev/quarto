import * as vscode from "vscode";
import * as assert from "assert";

import { isExecutableLanguageBlock, TokenCodeBlock, TokenMath } from "quarto-core";
import { MarkdownEngine } from "../markdown/engine";
import { codeWithoutOptionsFromBlock, documentExecutableLanguages } from "../providers/cell/executors";
import type * as positron from "positron";
import {
  contributedRuntimeLanguages,
  hasPositronRuntime,
  hostExplainUnrunnableCell,
  kHostExplainUnrunnableCellCommand,
  onDidChangeRuntimeLanguages,
  positronExtensionHost,
  trackRuntimeLanguagesWith,
  positronRuntimeLanguage,
  positronCellCodeForRuntime,
  hostRunsHostedCellsInline,
  kHostHostedCellLanguagesCommand,
  resetHostedCellLanguages,
} from "../host/positron";
import { TestLogOutputChannel } from "./fixtures/test-log-output-channel";
import { cellOptions } from "../providers/cell/options";
import { isKnitrDocument, rcppWithSourceCpp } from "../host/executors";
import { extensionHost } from "../host";

suite("Code sent for execution", function () {
  const engine = new MarkdownEngine();

  /**
   * Parses `content` as an in-memory Quarto document and returns the code of
   * its single executable cell, as it would be sent to an executor (without
   * the trailing newline, which isn't what's under test here).
   */
  async function executedCode(content: string): Promise<string> {
    const doc = await vscode.workspace.openTextDocument({
      language: "quarto",
      content,
    });
    const blocks = engine.parse(doc).filter(isExecutableLanguageBlock);
    assert.strictEqual(blocks.length, 1, "expected exactly one executable cell");
    return codeWithoutOptionsFromBlock(blocks[0] as TokenMath | TokenCodeBlock).trimEnd();
  }

  test("strips *| options from a sas cell", async function () {
    assert.strictEqual(
      await executedCode("```{sas}\n*| label: a;\n*| echo: false;\nproc print data=sashelp.class; run;\n```"),
      "proc print data=sashelp.class; run;"
    );
  });

  test("strips #| options from a ggsql cell, as quarto-cli and the ggsql docs write them", async function () {
    // ggsql's options are `--|`, but quarto-cli reads `#|` for ggsql, and `#`
    // isn't a comment in ggsql, so these lines must not reach the console
    assert.strictEqual(
      await executedCode("```{ggsql}\n#| label: a\n#| error: true\nVISUALISE x, y FROM df DRAW point\n```"),
      "VISUALISE x, y FROM df DRAW point"
    );
  });

  test("reads ggsql cell options written with #| or --|", function () {
    assert.deepStrictEqual(cellOptions("ggsql", ["#| eval: false", "select 1"]), { eval: false });
    assert.deepStrictEqual(cellOptions("ggsql", ["--| eval: false", "select 1"]), { eval: false });
    // sql has no such alternative: a `#|` line there is code
    assert.deepStrictEqual(cellOptions("sql", ["#| eval: false", "select 1"]), {});
  });

  test("strips #| options from a Python cell", async function () {
    assert.strictEqual(
      await executedCode("```{python}\n#| label: a\n#| echo: false\nx = 1\n```"),
      "x = 1"
    );
  });

  test("strips #| options from a bash cell", async function () {
    assert.strictEqual(
      await executedCode("```{bash}\n#| label: a\necho hi\n```"),
      "echo hi"
    );
  });

  test("strips --| options from a ggsql cell, uncovering a -- @connect line", async function () {
    // the ggsql kernel only honors `-- @connect:` among a cell's leading lines
    assert.strictEqual(
      await executedCode("```{ggsql}\n--| label: plot\n--| echo: false\n-- @connect: duckdb://memory\nvisualise x from t draw point\n```"),
      "-- @connect: duckdb://memory\nvisualise x from t draw point"
    );
  });

  test("strips --| options from a sql cell, and only the leading ones", async function () {
    assert.strictEqual(
      await executedCode("```{sql}\n--|label: q\nselect 1\n--| not an option\n```"),
      "select 1\n--| not an option"
    );
  });

  test("leaves a cell without options as it is", async function () {
    assert.strictEqual(await executedCode("```{sql}\nselect 1\n```"), "select 1");
    assert.strictEqual(await executedCode("```{python}\nx = 1\n```"), "x = 1");
  });

  test("sends nothing for a cell of only options", async function () {
    assert.strictEqual(await executedCode("```{python}\n#| label: a\n```"), "");
    assert.strictEqual(await executedCode("```{ggsql}\n--| label: a\n```"), "");
  });

  test("keeps #| lines in a language whose options use other comment characters", async function () {
    // stata has an executor, but its cell options are written as `*|`; a `#|`
    // line is code, not an option, so it is sent as is
    assert.strictEqual(
      await executedCode("```{stata}\n#| label: a\ndisplay 1\n```"),
      "#| label: a\ndisplay 1"
    );
  });
});

suite("Languages with a Positron runtime", function () {
  test("reads the languageRuntimes contributions of extensions", function () {
    const languages = contributedRuntimeLanguages([
      { packageJSON: { contributes: { languageRuntimes: [{ languageId: "sas" }] } } },
      { packageJSON: { contributes: { languageRuntimes: [{ languageId: "ggsql" }, { languageId: "sas" }] } } },
      { packageJSON: { contributes: { languages: [{ id: "markdown" }] } } },
      { packageJSON: {} },
      { packageJSON: undefined },
    ]);
    assert.deepStrictEqual([...languages].sort(), ["ggsql", "sas"]);
  });

  test("ignores malformed languageRuntimes contributions", function () {
    const languages = contributedRuntimeLanguages([
      { packageJSON: { contributes: { languageRuntimes: { languageId: "sas" } } } },
      { packageJSON: { contributes: { languageRuntimes: [null, {}, { languageId: 1 }, { languageId: "" }] } } },
    ]);
    assert.deepStrictEqual([...languages], []);
  });

  /**
   * Fake runtime and extensions APIs for `trackRuntimeLanguagesWith`, and a
   * counter of how often `onDidChangeRuntimeLanguages` fires.
   */
  function fakeApis(registered: Thenable<string[]> = Promise.resolve([])) {
    const onDidRegisterRuntime = new vscode.EventEmitter<positron.LanguageRuntimeMetadata>();
    const onDidChangeExtensions = new vscode.EventEmitter<void>();
    const metadata = (languageId: string) => ({ languageId }) as positron.LanguageRuntimeMetadata;
    const fakes = {
      runtime: {
        getRegisteredRuntimes: () => registered.then((ids) => ids.map(metadata)),
        onDidRegisterRuntime: onDidRegisterRuntime.event,
      },
      contributions: [] as string[],
      extensions: {
        get all() {
          return fakes.contributions.map((languageId) => ({
            packageJSON: { contributes: { languageRuntimes: [{ languageId }] } },
          })) as unknown as readonly vscode.Extension<unknown>[];
        },
        onDidChange: onDidChangeExtensions.event,
      },
      registerRuntime: (languageId: string) => onDidRegisterRuntime.fire(metadata(languageId)),
      changeExtensions: (languageIds: string[]) => {
        fakes.contributions = languageIds;
        onDidChangeExtensions.fire();
      },
      changes: 0,
    };
    return fakes;
  }

  let tracking: vscode.Disposable | undefined;
  let listener: vscode.Disposable | undefined;

  function track(fakes: ReturnType<typeof fakeApis>, outputChannel?: vscode.LogOutputChannel) {
    listener = onDidChangeRuntimeLanguages(() => fakes.changes++);
    tracking = trackRuntimeLanguagesWith(fakes.runtime, fakes.extensions, outputChannel);
  }

  teardown(function () {
    tracking?.dispose();
    listener?.dispose();
    tracking = listener = undefined;
  });

  test("fires once when a runtime registers a new language", async function () {
    const fakes = fakeApis(Promise.resolve(["ggsql"]));
    track(fakes);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(hasPositronRuntime("ggsql"));
    assert.strictEqual(fakes.changes, 1);

    fakes.registerRuntime("sas");
    assert.ok(hasPositronRuntime("sas"));
    assert.strictEqual(fakes.changes, 2);

    // a second runtime for a known language changes nothing
    fakes.registerRuntime("sas");
    assert.strictEqual(fakes.changes, 2);
  });

  test("fires when an extension change adds or removes a contributed language", function () {
    const fakes = fakeApis();
    track(fakes);
    assert.ok(!hasPositronRuntime("sas"));

    fakes.changeExtensions(["sas"]);
    assert.ok(hasPositronRuntime("sas"));
    assert.strictEqual(fakes.changes, 1);

    // an unrelated extension change doesn't fire
    fakes.changeExtensions(["sas"]);
    assert.strictEqual(fakes.changes, 1);

    fakes.changeExtensions([]);
    assert.ok(!hasPositronRuntime("sas"));
    assert.strictEqual(fakes.changes, 2);
  });

  test("doesn't fire when a contributed language registers its runtime", function () {
    const fakes = fakeApis();
    fakes.contributions = ["sas"];
    track(fakes);
    assert.ok(hasPositronRuntime("sas"));

    fakes.registerRuntime("sas");
    assert.strictEqual(fakes.changes, 0);
  });

  test("logs a failure to get the registered runtimes", async function () {
    const errors: string[] = [];
    const outputChannel = new TestLogOutputChannel();
    outputChannel.error = (value: string) => { errors.push(value); };
    track(fakeApis(Promise.reject(new Error("no runtimes"))), outputChannel);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(errors, ["Failed to get registered runtimes: Error: no runtimes"]);
  });

  test("stops tracking when disposed", function () {
    const fakes = fakeApis();
    track(fakes);
    tracking?.dispose();

    fakes.registerRuntime("sas");
    fakes.changeExtensions(["ggsql"]);
    assert.ok(!hasPositronRuntime("sas"));
    assert.ok(!hasPositronRuntime("ggsql"));
    assert.strictEqual(fakes.changes, 0);
  });
});

suite("Cells the host runs", function () {
  const engine = new MarkdownEngine();

  /** Stands in for the languages that have a Positron runtime. */
  const runtimes = (...languages: string[]) => (language: string) => languages.includes(language);

  test("a {sql} cell runs in ggsql when ggsql has a runtime, except under knitr", function () {
    assert.strictEqual(positronRuntimeLanguage("sql", false, runtimes("ggsql")), "ggsql");
    // knitr renders {sql} cells with DBI, against another database
    assert.strictEqual(positronRuntimeLanguage("sql", true, runtimes("ggsql")), undefined);
    assert.strictEqual(positronRuntimeLanguage("sql", false, runtimes()), undefined);
  });

  test("a {sql} cell runs in a sql runtime of its own when ggsql doesn't run it", function () {
    assert.strictEqual(positronRuntimeLanguage("sql", true, runtimes("sql", "ggsql")), "sql");
    assert.strictEqual(positronRuntimeLanguage("sql", false, runtimes("sql")), "sql");
  });

  test("other cells run in a runtime of their own language, or Positron's own", function () {
    assert.strictEqual(positronRuntimeLanguage("ggsql", true, runtimes("ggsql")), "ggsql");
    assert.strictEqual(positronRuntimeLanguage("sas", false, runtimes("sas")), "sas");
    assert.strictEqual(positronRuntimeLanguage("python", false, runtimes()), "python");
    assert.strictEqual(positronRuntimeLanguage("mermaid", false, runtimes()), undefined);
    // bash has an executor in this extension, not a Positron runtime
    assert.strictEqual(positronRuntimeLanguage("bash", false, runtimes()), undefined);
  });

  test("Positron runs no {sql} cell without a ggsql runtime", async function () {
    // no extension provides a ggsql runtime to the test host
    const doc = await vscode.workspace.openTextDocument({
      language: "quarto",
      content: "```{python}\nx = 1\n```\n\n```{sql}\nselect 1\n```",
    });
    const host = positronExtensionHost();
    const languages = documentExecutableLanguages(host, doc, engine);
    assert.ok(languages.has("python") && !languages.has("sql"));
    // and falls back to this extension's own executors, which have none for sql
    assert.strictEqual(await host.cellExecutorForLanguage("sql", doc, engine, true), undefined);
    const executor = await host.cellExecutorForLanguage("python", doc, engine, true);
    assert.ok(executor?.executeInlineCells, "expected a Positron executor for python");
  });
});

suite("Cells the host explains it cannot run", function () {
  async function quartoDoc() {
    return await vscode.workspace.openTextDocument({
      language: "quarto",
      content: "---\nengine: knitr\n---\n\n```{sql}\nselect 1\n```\n",
    });
  }

  /** Registers a stand in for Positron's explain command answering `answer`. */
  function stubExplain(answer: () => unknown) {
    const calls: unknown[][] = [];
    const command = vscode.commands.registerCommand(
      kHostExplainUnrunnableCellCommand,
      (...args: unknown[]) => {
        calls.push(args);
        return answer();
      }
    );
    return { calls, dispose: () => command.dispose() };
  }

  test("explains nothing when Positron has no such command", async function () {
    const doc = await quartoDoc();
    assert.strictEqual(await hostExplainUnrunnableCell("sql", doc), false);
    assert.strictEqual(await positronExtensionHost().explainNoExecutor!("sql", doc), false);
  });

  test("asks Positron to explain, and reports whether it did", async function () {
    const doc = await quartoDoc();
    let explained: unknown = true;
    const stub = stubExplain(() => explained);
    try {
      assert.strictEqual(await positronExtensionHost().explainNoExecutor!("sql", doc), true);
      assert.strictEqual(String(stub.calls[0][0]), doc.uri.toString());
      assert.strictEqual(stub.calls[0][1], "sql");

      explained = false;
      assert.strictEqual(await hostExplainUnrunnableCell("sql", doc), false);
      explained = "yes";
      assert.strictEqual(await hostExplainUnrunnableCell("sql", doc), false);
    } finally {
      stub.dispose();
    }
  });

  test("treats a failing command as no explanation", async function () {
    const doc = await quartoDoc();
    const stub = stubExplain(() => { throw new Error("boom"); });
    try {
      assert.strictEqual(await hostExplainUnrunnableCell("sql", doc), false);
    } finally {
      stub.dispose();
    }
  });
});

suite("Knitr documents", function () {
  const engine = new MarkdownEngine();
  const rCell = "```{r}\n1 + 1\n```\n";
  const pythonCell = "```{python}\n1 + 1\n```\n";

  async function isKnitr(content: string, language = "quarto") {
    return isKnitrDocument(await vscode.workspace.openTextDocument({ language, content }), engine);
  }

  test("are those whose front matter chooses knitr", async function () {
    assert.strictEqual(await isKnitr(`---\nengine: knitr\n---\n\n${pythonCell}`), true);
    assert.strictEqual(await isKnitr(`---\nknitr: true\n---\n\n${pythonCell}`), true);
  });

  test("are not those whose front matter chooses another engine", async function () {
    assert.strictEqual(await isKnitr(`---\nengine: jupyter\n---\n\n${rCell}`), false);
    assert.strictEqual(await isKnitr(`---\njupyter: ir\n---\n\n${rCell}`), false);
  });

  test("are otherwise those with R cells", async function () {
    assert.strictEqual(await isKnitr(`${pythonCell}\n${rCell}`), true);
    assert.strictEqual(await isKnitr(pythonCell), false);
    assert.strictEqual(await isKnitr("Text\n"), false);
  });
});

suite("Rcpp cells", function () {
  test("are executable only in knitr documents", async function () {
    const engine = new MarkdownEngine();
    const doc = (header: string) => vscode.workspace.openTextDocument({
      language: "quarto",
      content: `${header}\`\`\`{python}\nx = 1\n\`\`\`\n\n\`\`\`{Rcpp}\nint one() { return 1; }\n\`\`\`\n`,
    });
    // the host this suite runs in: VS Code's, or Positron's
    const host = extensionHost();
    for (const knitr of ["---\nengine: knitr\n---\n\n", "```{r}\nx <- 1\n```\n\n"]) {
      assert.ok(documentExecutableLanguages(host, await doc(knitr), engine).has("Rcpp"), knitr);
    }
    for (const other of ["---\nengine: jupyter\n---\n\n", ""]) {
      const languages = documentExecutableLanguages(host, await doc(other), engine);
      assert.ok(languages.has("python") && !languages.has("Rcpp"), other);
    }
  });

  test("are compiled with Rcpp::sourceCpp() in R", function () {
    assert.strictEqual(
      rcppWithSourceCpp("// [[Rcpp::export]]\nint one() { return 1; }"),
      'Rcpp::sourceCpp(code = r"--(// [[Rcpp::export]]\nint one() { return 1; })--")'
    );
  });

  test("use a raw string delimiter that doesn't occur in the code", function () {
    // a C++ raw string with the same delimiter as the R raw string
    const code = 'std::string s = R"--(a)--";\nstd::string t = R"---(b)---";';
    assert.strictEqual(
      rcppWithSourceCpp(code),
      `Rcpp::sourceCpp(code = r"----(${code})----")`
    );
  });

  test("read //| option lines, as knitr does", function () {
    assert.deepStrictEqual(
      cellOptions("Rcpp", ["//| eval: false", "int x;"]),
      { eval: false }
    );
  });
});

suite("Rcpp cells in Positron", function () {
  const engine = new MarkdownEngine();

  async function rcppDoc(engineName = "knitr") {
    return await vscode.workspace.openTextDocument({
      language: "quarto",
      content: `---\nengine: ${engineName}\n---\n\n\`\`\`{Rcpp}\nint one() { return 1; }\n\`\`\`\n`,
    });
  }

  /** Registers a stand in for Positron's hosted cell languages command. */
  function stubHostedLanguages(answer: () => unknown): vscode.Disposable {
    return vscode.commands.registerCommand(kHostHostedCellLanguagesCommand, answer);
  }

  // each test stubs the command its own way
  setup(function () {
    resetHostedCellLanguages();
  });

  test("run in the r runtime in knitr documents, so they run together with {r} cells", function () {
    assert.strictEqual(positronRuntimeLanguage("Rcpp", true, () => false), "r");
    // only knitr runs {Rcpp} cells at render
    assert.strictEqual(positronRuntimeLanguage("Rcpp", false, () => false), undefined);
  });

  test("run only in knitr documents", async function () {
    const host = positronExtensionHost();
    assert.ok(documentExecutableLanguages(host, await rcppDoc(), engine).has("Rcpp"));
    const jupyter = await rcppDoc("jupyter");
    assert.ok(!documentExecutableLanguages(host, jupyter, engine).has("Rcpp"));
    // and don't fall back to this extension's own Rcpp executor
    assert.strictEqual(await host.cellExecutorForLanguage("Rcpp", jupyter, engine, true), undefined);
  });

  test("run in R as Rcpp::sourceCpp() calls, and other cells as they are", function () {
    assert.strictEqual(positronCellCodeForRuntime("Rcpp", "int x;"), rcppWithSourceCpp("int x;"));
    assert.strictEqual(positronCellCodeForRuntime("r", "x <- 1"), "x <- 1");
  });

  test("don't run inline when Positron doesn't list them", async function () {
    assert.strictEqual(await hostRunsHostedCellsInline("Rcpp"), false);
    const executor = await positronExtensionHost().cellExecutorForLanguage("Rcpp", await rcppDoc(), engine);
    assert.ok(executor?.runsWholeCell);
    assert.strictEqual(executor?.executeInlineCells, undefined);
    assert.strictEqual(executor?.executeSelection, undefined);
    assert.strictEqual(executor?.executeAtPosition, undefined);
  });

  test("run inline when Positron lists them", async function () {
    const stub = stubHostedLanguages(() => ["rcpp"]);
    try {
      assert.strictEqual(await hostRunsHostedCellsInline("Rcpp"), true);
      const executor = await positronExtensionHost().cellExecutorForLanguage("Rcpp", await rcppDoc(), engine);
      assert.ok(executor?.runsWholeCell);
      assert.ok(executor?.executeInlineCells);
    } finally {
      stub.dispose();
    }
  });

  test("don't run inline when Positron lists other languages or its command fails", async function () {
    let stub = stubHostedLanguages(() => ["other"]);
    try {
      assert.strictEqual(await hostRunsHostedCellsInline("Rcpp"), false);
    } finally {
      stub.dispose();
    }
    resetHostedCellLanguages();
    stub = stubHostedLanguages(() => { throw new Error("boom"); });
    try {
      assert.strictEqual(await hostRunsHostedCellsInline("Rcpp", new TestLogOutputChannel()), false);
    } finally {
      stub.dispose();
    }
  });

  test("ask Positron for its hosted cell languages once, after it answers a list", async function () {
    let asked = 0;
    const stub = stubHostedLanguages(() => { asked++; return ["rcpp"]; });
    try {
      assert.strictEqual(await hostRunsHostedCellsInline("Rcpp"), true);
      assert.strictEqual(await hostRunsHostedCellsInline("Rcpp"), true);
      assert.strictEqual(asked, 1);
    } finally {
      stub.dispose();
    }
  });

  test("ask Positron again while its command is missing or fails", async function () {
    assert.strictEqual(await hostRunsHostedCellsInline("Rcpp"), false);
    let fail = true;
    const stub = stubHostedLanguages(() => {
      if (fail) {
        throw new Error("boom");
      }
      return ["rcpp"];
    });
    try {
      assert.strictEqual(await hostRunsHostedCellsInline("Rcpp", new TestLogOutputChannel()), false);
      fail = false;
      assert.strictEqual(await hostRunsHostedCellsInline("Rcpp"), true);
    } finally {
      stub.dispose();
    }
  });
});
