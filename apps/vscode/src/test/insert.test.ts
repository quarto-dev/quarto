import * as vscode from "vscode";
import * as assert from "assert";
import { examplesOutUri, openAndShowExamplesOutTextDocument, WORKSPACE_PATH } from "./test-utils";

suite("Insert Code Cell", function () {
  suiteSetup(async function () {
    await vscode.workspace.fs.delete(examplesOutUri(), { recursive: true });
    await vscode.workspace.fs.copy(vscode.Uri.file(WORKSPACE_PATH), examplesOutUri());
  });

  teardown(async function () {
    await vscode.commands.executeCommand("undo");
  });

  // format/basics.qmd (0-indexed lines):
  //   9:  ```{python}
  //   10: x = 1 + 1       <- inside python block
  //   11: ```
  //   13: More markdown text.  <- between blocks
  //   15: ```{r}
  //   16: y <- 1 + 1      <- inside r block
  //   17: ```
  //   19: Final line.     <- after all blocks
  //    7: Some regular text here.  <- before all blocks

  suite("Language from cursor context", function () {
    test("Uses language of block when cursor is inside a Python block", async function () {
      const { doc, editor } = await openAndShowExamplesOutTextDocument("format/basics.qmd");
      const before = countOccurrences(doc.getText(), "```{python}");

      editor.selection = new vscode.Selection(10, 0, 10, 0);
      await vscode.commands.executeCommand("quarto.insertCodeCell");

      assert.strictEqual(countOccurrences(doc.getText(), "```{python}"), before + 1);
    });

    test("Uses language of block when cursor is inside an R block", async function () {
      const { doc, editor } = await openAndShowExamplesOutTextDocument("format/basics.qmd");
      const before = countOccurrences(doc.getText(), "```{r}");

      editor.selection = new vscode.Selection(16, 0, 16, 0);
      await vscode.commands.executeCommand("quarto.insertCodeCell");

      assert.strictEqual(countOccurrences(doc.getText(), "```{r}"), before + 1);
    });

    test("Uses language of nearest preceding block when cursor is between blocks", async function () {
      const { doc, editor } = await openAndShowExamplesOutTextDocument("format/basics.qmd");
      const before = countOccurrences(doc.getText(), "```{python}");

      editor.selection = new vscode.Selection(13, 0, 13, 0);
      await vscode.commands.executeCommand("quarto.insertCodeCell");

      assert.strictEqual(countOccurrences(doc.getText(), "```{python}"), before + 1);
    });

    test("Uses language of first following block when cursor precedes all blocks", async function () {
      const { doc, editor } = await openAndShowExamplesOutTextDocument("format/basics.qmd");
      const before = countOccurrences(doc.getText(), "```{python}");

      editor.selection = new vscode.Selection(7, 0, 7, 0);
      await vscode.commands.executeCommand("quarto.insertCodeCell");

      assert.strictEqual(countOccurrences(doc.getText(), "```{python}"), before + 1);
    });

    test("Uses language of last block when cursor follows all blocks", async function () {
      const { doc, editor } = await openAndShowExamplesOutTextDocument("format/basics.qmd");
      const before = countOccurrences(doc.getText(), "```{r}");

      editor.selection = new vscode.Selection(19, 0, 19, 0);
      await vscode.commands.executeCommand("quarto.insertCodeCell");

      assert.strictEqual(countOccurrences(doc.getText(), "```{r}"), before + 1);
    });
  });

  suite("Splitting the cell at the cursor", function () {
    const PYTHON_CELL_LINES = [
      "---",
      "title: Test",
      "---",
      "",
      "```{python}",  // line 4
      "1 + 1",        // line 5
      "",             // line 6
      "2 + 2",        // line 7
      "```",          // line 8
      "",
    ];
    const PYTHON_CELL_DOC = PYTHON_CELL_LINES.join("\n");

    test("Splits the cell in two when cursor is between statements", async function () {
      const { doc, editor } = await openTestDocument("insert-test-split.qmd", PYTHON_CELL_DOC);

      editor.selection = new vscode.Selection(6, 0, 6, 0);
      await vscode.commands.executeCommand("quarto.insertCodeCell");

      assert.strictEqual(
        doc.getText(),
        [
          "---",
          "title: Test",
          "---",
          "",
          "```{python}",
          "1 + 1",
          "```",
          "",
          "```{python}",
          "2 + 2",
          "```",
          "",
        ].join("\n")
      );
      // cursor lands at the start of the second cell's body
      assert.deepStrictEqual(
        [editor.selection.active.line, editor.selection.active.character],
        [9, 0]
      );
    });

    test("Inserts an empty cell above when cursor is on the first line of the cell body", async function () {
      const { doc, editor } = await openTestDocument("insert-test-split-above.qmd", PYTHON_CELL_DOC);

      editor.selection = new vscode.Selection(5, 0, 5, 0);
      await vscode.commands.executeCommand("quarto.insertCodeCell");

      assert.strictEqual(
        doc.getText(),
        [
          "---",
          "title: Test",
          "---",
          "",
          "```{python}",
          "",
          "```",
          "",
          "```{python}",
          "1 + 1",
          "",
          "2 + 2",
          "```",
          "",
        ].join("\n")
      );
      // cursor lands in the new empty cell
      assert.deepStrictEqual(
        [editor.selection.active.line, editor.selection.active.character],
        [5, 0]
      );
    });

    test("Inserts an empty cell below when cursor is on the closing fence", async function () {
      const { doc, editor } = await openTestDocument("insert-test-split-below.qmd", PYTHON_CELL_DOC);

      editor.selection = new vscode.Selection(8, 0, 8, 0);
      await vscode.commands.executeCommand("quarto.insertCodeCell");

      assert.strictEqual(
        doc.getText(),
        [
          "---",
          "title: Test",
          "---",
          "",
          "```{python}",
          "1 + 1",
          "",
          "2 + 2",
          "```",
          "",
          "```{python}",
          "",
          "```",
          "",
        ].join("\n")
      );
      // cursor lands in the new empty cell
      assert.deepStrictEqual(
        [editor.selection.active.line, editor.selection.active.character],
        [11, 0]
      );
    });

    test("Splits the cell in three around a selection", async function () {
      const content = [
        "```{python}",  // line 0
        "a = 1",        // line 1
        "b = 2",        // line 2
        "c = 3",        // line 3
        "```",          // line 4
        "",
      ].join("\n");
      const { doc, editor } = await openTestDocument("insert-test-split-selection.qmd", content);

      editor.selection = new vscode.Selection(2, 0, 2, 5);
      await vscode.commands.executeCommand("quarto.insertCodeCell");

      assert.strictEqual(
        doc.getText(),
        [
          "```{python}",
          "a = 1",
          "```",
          "",
          "```{python}",
          "b = 2",
          "```",
          "",
          "```{python}",
          "c = 3",
          "```",
          "",
        ].join("\n")
      );
      // cursor lands in the cell holding the selected code
      assert.deepStrictEqual(
        [editor.selection.active.line, editor.selection.active.character],
        [5, 0]
      );
    });

    test("Copies a labeled header to only the first cell", async function () {
      const content = [
        "```{r setup, include=FALSE}",  // line 0
        "x <- 1",                       // line 1
        "",                             // line 2
        "y <- 2",                       // line 3
        "```",                          // line 4
        "",
      ].join("\n");
      const { doc, editor } = await openTestDocument("insert-test-split-label.qmd", content);

      editor.selection = new vscode.Selection(2, 0, 2, 0);
      await vscode.commands.executeCommand("quarto.insertCodeCell");

      // duplicating the header would duplicate the chunk label, so the second
      // cell gets a bare language header
      assert.strictEqual(
        doc.getText(),
        [
          "```{r setup, include=FALSE}",
          "x <- 1",
          "```",
          "",
          "```{r}",
          "y <- 2",
          "```",
          "",
        ].join("\n")
      );
    });

    test("Preserves CRLF line endings without mixing in LF", async function () {
      const { doc, editor } = await openTestDocument(
        "insert-test-split-crlf.qmd",
        PYTHON_CELL_LINES.join("\r\n")
      );

      editor.selection = new vscode.Selection(6, 0, 6, 0);
      await vscode.commands.executeCommand("quarto.insertCodeCell");

      assert.strictEqual(
        doc.getText(),
        [
          "---",
          "title: Test",
          "---",
          "",
          "```{python}",
          "1 + 1",
          "```",
          "",
          "```{python}",
          "2 + 2",
          "```",
          "",
        ].join("\r\n")
      );
      // no bare LF anywhere in the document
      assert.ok(!/[^\r]\n/.test(doc.getText()));
    });

    test("Does not split an unclosed cell; inserts a new cell below instead", async function () {
      const content = [
        "```{python}",  // line 0 (fence is never closed)
        "1 + 1",        // line 1
        "",             // line 2
        "Some prose.",  // line 3
        "",
      ].join("\n");
      const { doc, editor } = await openTestDocument("insert-test-unclosed.qmd", content);

      editor.selection = new vscode.Selection(2, 0, 2, 0);
      await vscode.commands.executeCommand("quarto.insertCodeCell");

      // an unclosed fence parses to the end of the document; splitting it
      // would pull the prose into a code cell, so the block is left untouched
      // and the new cell goes below it
      assert.ok(doc.getText().startsWith("```{python}\n1 + 1\n\nSome prose."));
      assert.strictEqual(countOccurrences(doc.getText(), "```{python}"), 2);
    });

    for (const [file, above] of [
      ["insert-test-math.qmd", "$$\nx\n$$\n"],
      ["insert-test-math-text.qmd", "$$\nx\n$$\nSome\nprose.\n"],
    ]) {
      test(`Inserts a new cell below display math and text directly after it (${file})`, async function () {
        const below = "More prose.\n\nEnd.\n";
        const { doc, editor } = await openTestDocument(file, `${above}\n${below}`);

        editor.selection = new vscode.Selection(1, 0, 1, 0);
        await vscode.commands.executeCommand("quarto.insertCodeCell");

        assert.strictEqual(doc.getText(), `${above}\n\`\`\`{tex}\n\n\`\`\`\n${below}`);
      });
    }

    test("Inserts a new cell below an unclosed cell that ends the document", async function () {
      const { doc, editor } = await openTestDocument("insert-test-unclosed-end.qmd", "```{python}\n1 + 1");

      editor.selection = new vscode.Selection(1, 5, 1, 5);
      await vscode.commands.executeCommand("quarto.insertCodeCell");

      assert.strictEqual(doc.getText(), "```{python}\n1 + 1\n```{python}\n\n```");
    });
  });

  suite("Language picker fallback", function () {
    test("Inserts a code fence when document has no executable code cells", async function () {
      const content = "---\ntitle: Test\n---\n\nJust some markdown.\n";
      const uri = examplesOutUri("insert-test-empty.qmd");
      await vscode.workspace.fs.writeFile(uri, Buffer.from(content, "utf8") as Uint8Array);

      const doc = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(doc);
      editor.selection = new vscode.Selection(4, 0, 4, 0);
      await vscode.commands.executeCommand("quarto.insertCodeCell");

      assert.ok(doc.getText().includes("```{"));
    });
  });
});

function countOccurrences(text: string, substring: string): number {
  return text.split(substring).length - 1;
}

async function openTestDocument(fileName: string, content: string) {
  const uri = examplesOutUri(fileName);
  await vscode.workspace.fs.writeFile(uri, Buffer.from(content, "utf8") as Uint8Array);
  const doc = await vscode.workspace.openTextDocument(uri);
  const editor = await vscode.window.showTextDocument(doc);
  return { doc, editor };
}
