import * as vscode from "vscode";
import * as assert from "assert";
import { wait } from "./test-utils";

const kCursor = "‸";

suite("Enter on cell option lines", function () {
  teardown(async function () {
    await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
  });

  test("Continues an option line", async function () {
    await assertEnter(
      ["```{r}", "#| echo: false‸", "1 + 1", "```"],
      ["```{r}", "#| echo: false", "#| ‸", "1 + 1", "```"]
    );
  });

  test("Continues with the comment characters of the cell's language", async function () {
    await assertEnter(
      ["```{sql}", "--| echo: false‸", "```"],
      ["```{sql}", "--| echo: false", "--| ‸", "```"]
    );
  });

  test("Continues with the alternative comment characters of the cell's language", async function () {
    await assertEnter(
      ["```{ggsql}", "#| echo: false‸", "```"],
      ["```{ggsql}", "#| echo: false", "#| ‸", "```"]
    );
  });

  test("Keeps the spacing of the option marker", async function () {
    await assertEnter(
      ["```{python}", "# | echo: false‸", "```"],
      ["```{python}", "# | echo: false", "# | ‸", "```"]
    );
  });

  test("Keeps the indentation of the option line", async function () {
    await assertEnter(
      ["  ```{r}", "  #| echo: false‸", "  ```"],
      ["  ```{r}", "  #| echo: false", "  #| ‸", "  ```"]
    );
  });

  test("Splits an option line at the cursor", async function () {
    await assertEnter(
      ["```{r}", "#| echo: ‸false", "```"],
      ["```{r}", "#| echo: ", "#| ‸false", "```"]
    );
  });

  test("Clears an empty option line and stays on it", async function () {
    // importantly, does not add an extra new line here!
    await assertEnter(
      ["```{r}", "#| echo: false", "#| ‸", "1 + 1", "```"],
      ["```{r}", "#| echo: false", "‸", "1 + 1", "```"]
    );
  });

  test("Keeps the indentation of a cleared option line", async function () {
    await assertEnter(
      ["  ```{r}", "  #| echo: false", "  #| ‸", "  ```"],
      ["  ```{r}", "  #| echo: false", "  ‸", "  ```"]
    );
  });

  test("Handles repeated Enter presses in order", async function () {
    const editor = await openEditor(["```{r}", "#| echo: false‸", "```"]);

    await Promise.all([
      vscode.commands.executeCommand("quarto.continueCellOptionsOnEnter"),
      vscode.commands.executeCommand("quarto.continueCellOptionsOnEnter"),
    ]);

    assert.deepStrictEqual(editorLines(editor), ["```{r}", "#| echo: false", "‸", "```"]);
  });

  test("Inserts a plain new line on a code line", async function () {
    await assertEnter(
      ["```{r}", "#| echo: false", "1 + 1‸", "```"],
      ["```{r}", "#| echo: false", "1 + 1", "‸", "```"]
    );
  });

  test("Inserts a plain new line before the option marker", async function () {
    await assertEnter(
      ["```{r}", "‸#| echo: false", "```"],
      ["```{r}", "", "‸#| echo: false", "```"]
    );
  });

  test("Inserts a plain new line outside of code cells", async function () {
    await assertEnter(
      ["| a | b |‸", "", "```{r}", "1 + 1", "```"],
      ["| a | b |", "‸", "", "```{r}", "1 + 1", "```"]
    );
  });

  test("Inserts a plain new line in code blocks that are not cells", async function () {
    // not `{r}`!
    await assertEnter(
      ["```r", "#| echo: false‸", "```"],
      ["```r", "#| echo: false", "‸", "```"]
    );
  });

  test("Inserts a plain new line on the sql option marker in an r cell", async function () {
    // i.e. can't continue another language's cell option block by mistake
    await assertEnter(
      ["```{r}", "--| echo: false‸", "```"],
      ["```{r}", "--| echo: false", "‸", "```"]
    );
  });

  test("Inserts a plain new line on the r option marker in a sql cell", async function () {
    // i.e. can't continue another language's cell option block by mistake
    await assertEnter(
      ["```{sql}", "#| echo: false‸", "```"],
      ["```{sql}", "#| echo: false", "‸", "```"]
    );
  });

  test("Continues an option line that is a block comment", async function () {
    await assertEnter(
      ["```{sas}", "*| echo: false;‸", "proc print; run;", "```"],
      ["```{sas}", "*| echo: false;", "*| ‸;", "proc print; run;", "```"]
    );
  });

  test("Continues a block comment option line with its spacing", async function () {
    await assertEnter(
      ["```{c}", "/*| echo: false */‸", "```"],
      ["```{c}", "/*| echo: false */", "/*| ‸ */", "```"]
    );
  });

  test("Continues a block comment option line from before its closing characters", async function () {
    await assertEnter(
      ["```{sas}", "*| echo: false‸;", "```"],
      ["```{sas}", "*| echo: false;", "*| ‸;", "```"]
    );
  });

  test("Keeps the indentation of a block comment option line", async function () {
    await assertEnter(
      ["  ```{sas}", "  *| echo: false;‸", "  ```"],
      ["  ```{sas}", "  *| echo: false;", "  *| ‸;", "  ```"]
    );
  });

  test("Splits a block comment option line at the cursor", async function () {
    await assertEnter(
      ["```{c}", "/*| echo: ‸false */", "```"],
      ["```{c}", "/*| echo: */", "/*| ‸false */", "```"]
    );
  });

  test("Clears an empty block comment option line and stays on it", async function () {
    await assertEnter(
      ["```{sas}", "*| echo: false;", "*| ‸;", "```"],
      ["```{sas}", "*| echo: false;", "‸", "```"]
    );
  });

  test("Clears an empty block comment option line with spacing", async function () {
    await assertEnter(
      ["```{c}", "/*| ‸ */", "```"],
      ["```{c}", "‸", "```"]
    );
  });

  test("Inserts a plain new line on a block comment option line without its closing characters", async function () {
    await assertEnter(
      ["```{sas}", "*| echo: false‸", "```"],
      ["```{sas}", "*| echo: false", "‸", "```"]
    );
  });

  test("Inserts a plain new line on the sas option marker in an r cell", async function () {
    await assertEnter(
      ["```{r}", "*| echo: false;‸", "```"],
      ["```{r}", "*| echo: false;", "‸", "```"]
    );
  });

  test("Inserts a plain new line on a markdown list item that looks like an option", async function () {
    await assertEnter(
      ["* | a | b |‸", "", "```{sas}", "proc print; run;", "```"],
      ["* | a | b |", "‸", "", "```{sas}", "proc print; run;", "```"]
    );
  });

  test("Uses the document's line endings", async function () {
    // we insert `\n` and vs code handles line ending conversion for us
    const editor = await openEditor(["```{r}", "#| echo: false‸", "1 + 1", "```"], "\r\n");
    assert.strictEqual(editor.document.eol, vscode.EndOfLine.CRLF);

    await vscode.commands.executeCommand("quarto.continueCellOptionsOnEnter");
    editor.selection = new vscode.Selection(3, 5, 3, 5);
    await vscode.commands.executeCommand("quarto.continueCellOptionsOnEnter");

    assert.strictEqual(
      editor.document.getText(),
      ["```{r}", "#| echo: false", "#| ", "1 + 1", "", "```"].join("\r\n")
    );
  });

  test("Leaves a new line inserted by an edit alone", async function () {
    // very important case! Air and other formatters may purposefully insert a
    // full blank line between cell option blocks and the code itself. this is
    // NOT a continuation request, i.e. it is not an `Enter` key press.
    const editor = await openEditor(["```{r}", "#| echo: false‸", "1 + 1", "```"]);

    // mock Air inserting a `\n` to separate the cell option block from `1 + 1`
    const edit = new vscode.WorkspaceEdit();
    edit.insert(editor.document.uri, editor.selection.active, "\n");
    await vscode.workspace.applyEdit(edit);
    await wait(200);

    assert.deepStrictEqual(
      editor.document.getText().split("\n"),
      ["```{r}", "#| echo: false", "", "1 + 1", "```"]
    );
  });
});

// Helper for checking text before and after `quarto.continueCellOptionsOnEnter`
// is run at the cursor
async function assertEnter(before: string[], after: string[]) {
  const editor = await openEditor(before);
  await vscode.commands.executeCommand("quarto.continueCellOptionsOnEnter");
  assert.deepStrictEqual(editorLines(editor), after);
}

async function openEditor(lines: string[], eol = "\n"): Promise<vscode.TextEditor> {
  const line = lines.findIndex((text) => text.includes(kCursor));
  const character = lines[line].indexOf(kCursor);
  const content = lines.join(eol).replace(kCursor, "");

  const document = await vscode.workspace.openTextDocument({ language: "quarto", content });
  const editor = await vscode.window.showTextDocument(document);
  editor.selection = new vscode.Selection(line, character, line, character);

  return editor;
}

function editorLines(editor: vscode.TextEditor): string[] {
  const document = editor.document;
  const offset = document.offsetAt(editor.selection.active);
  const text = document.getText();
  return (text.slice(0, offset) + kCursor + text.slice(offset)).split("\n");
}
