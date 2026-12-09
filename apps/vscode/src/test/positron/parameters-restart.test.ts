/*
 * parameters-restart.test.ts
 *
 * Positron-only integration test.
 *
 * With inline output, a document's cells run in a notebook session of the
 * document's uri. The parameters cell runs ahead of the first cell that is
 * run, and must run again once that session restarts, which the Positron
 * host tells from the session's runtime state (`cellSessionKey` in
 * `src/host/positron.ts`).
 *
 * As in `execute-cell.test.ts`, Positron's runtime API is stubbed rather than
 * a kernel started: the stub records the inline runs, and answers a notebook
 * session for the document whose restart the test announces.
 *
 * Copyright (C) 2026 by Posit Software, PBC
 */

import * as assert from "assert";
import * as os from "os";
import * as vscode from "vscode";
import { extension } from "../extension";

suite("Positron: parameters cell with inline output", function () {
  this.timeout(30000);

  const globalWithApi = globalThis as { acquirePositronApi?: () => unknown; };
  let originalAcquire: (() => unknown) | undefined;
  let previousInline: boolean | undefined;
  const tempDirs: vscode.Uri[] = [];

  const kQmd = [
    "---",
    "jupyter: python3",
    "---",
    "",
    "```{python}",
    "#| tags: [parameters]",
    "alpha = 0.1",
    "```",
    "",
    "```{python}",
    "print(alpha)",
    "```",
    "",
  ].join("\n");
  const kParametersLine = 6;
  const kUseLine = 10;

  setup(async function () {
    const config = vscode.workspace.getConfiguration();
    previousInline = config.inspect<boolean>("quarto.inlineOutput.enabled")?.globalValue;
    await config.update("quarto.inlineOutput.enabled", true, vscode.ConfigurationTarget.Global);
  });

  teardown(async function () {
    if (originalAcquire !== undefined) {
      globalWithApi.acquirePositronApi = originalAcquire;
      originalAcquire = undefined;
    }
    await vscode.workspace.getConfiguration().update(
      "quarto.inlineOutput.enabled", previousInline, vscode.ConfigurationTarget.Global
    );
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    for (const dir of tempDirs.splice(0)) {
      await vscode.workspace.fs.delete(dir, { recursive: true, useTrash: false });
    }
  });

  /**
   * Opens a saved copy of the document with the runtime stubbed. `runs` gets
   * the lines that each inline run covers, e.g. `[[6], [10]]` for a run of
   * the parameters cell and the cell that uses them. The document's inline
   * session starts at the first run; `restart` restarts it.
   */
  async function openWithFakeInlineSession() {
    const quarto = extension();
    if (!quarto.isActive) {
      await quarto.activate();
    }

    const dir = vscode.Uri.joinPath(vscode.Uri.file(os.tmpdir()), `quarto-parameters-${Date.now()}`);
    tempDirs.push(dir);
    const uri = vscode.Uri.joinPath(dir, "parameters.qmd");
    await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(kQmd));

    const runs: number[][][] = [];
    const stateEmitter = new vscode.EventEmitter<string>();
    const session = {
      metadata: { sessionId: `python-inline-${Date.now()}`, sessionMode: "notebook", notebookUri: uri },
      runtimeMetadata: { languageId: "python" },
      onDidChangeRuntimeState: stateEmitter.event,
    };
    let started = false;

    originalAcquire = globalWithApi.acquirePositronApi;
    const realApi = originalAcquire!() as { runtime: Record<string, unknown>; };
    const fakeRuntime = new Proxy(realApi.runtime, {
      get(target, prop, receiver) {
        if (prop === "executeInlineCell") {
          return (_uri: vscode.Uri, ranges: vscode.Range[]) => {
            started = true;
            runs.push(ranges.map((range) => {
              const lines: number[] = [];
              for (const line of [kParametersLine, kUseLine]) {
                if (range.start.line <= line && line <= range.end.line) {
                  lines.push(line);
                }
              }
              return lines;
            }));
            return Promise.resolve();
          };
        }
        if (prop === "getNotebookSession") {
          return (notebookUri: vscode.Uri) =>
            Promise.resolve(started && notebookUri.toString() === uri.toString() ? session : undefined);
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    globalWithApi.acquirePositronApi = () => new Proxy(realApi, {
      get(target, prop, receiver) {
        return prop === "runtime" ? fakeRuntime : Reflect.get(target, prop, receiver);
      },
    });

    const doc = await vscode.workspace.openTextDocument(uri);
    const editor = await vscode.window.showTextDocument(doc);
    const runCellAt = async (line: number) => {
      editor.selection = new vscode.Selection(line, 0, line, 0);
      await vscode.commands.executeCommand("quarto.runCurrentCell");
    };
    const restart = () => {
      for (const state of ["restarting", "starting", "ready", "idle"]) {
        stateEmitter.fire(state);
      }
    };
    return { runs, runCellAt, restart };
  }

  test("runs the parameters cell inline ahead of a cell, once", async function () {
    const { runs, runCellAt } = await openWithFakeInlineSession();
    await runCellAt(kUseLine);
    await runCellAt(kUseLine);
    assert.deepStrictEqual(runs, [[[kParametersLine], [kUseLine]], [[kUseLine]]]);
  });

  test("runs the parameters cell inline again once the inline session restarts", async function () {
    const { runs, runCellAt, restart } = await openWithFakeInlineSession();
    await runCellAt(kUseLine);
    restart();
    await runCellAt(kUseLine);
    await runCellAt(kUseLine);
    assert.deepStrictEqual(runs, [
      [[kParametersLine], [kUseLine]],
      [[kParametersLine], [kUseLine]],
      [[kUseLine]]
    ]);
  });

  test("does not run the parameters cell again when it is run by hand after a restart", async function () {
    const { runs, runCellAt, restart } = await openWithFakeInlineSession();
    await runCellAt(kUseLine);
    restart();
    await runCellAt(kParametersLine);
    await runCellAt(kUseLine);
    assert.deepStrictEqual(runs, [
      [[kParametersLine], [kUseLine]],
      [[kParametersLine]],
      [[kUseLine]]
    ]);
  });
});
