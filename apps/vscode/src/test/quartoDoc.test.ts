import * as vscode from "vscode";
import * as assert from "assert";
import { WORKSPACE_PATH, readOrCreateSnapshot, examplesOutUri, wait, roundtrip, openAndShowExamplesOutTextDocument, ROUNDTRIP_TIMEOUT } from "./test-utils";
import { isQuartoDoc } from "../core/doc";


suite("Quarto basics", function () {
  // Before running tests, copy `./examples` to a new folder `./examples-out`.
  // We copy to examples-out because the tests modify the files.
  suiteSetup(async function () {
    await vscode.workspace.fs.delete(examplesOutUri(), { recursive: true });
    await vscode.workspace.fs.copy(vscode.Uri.file(WORKSPACE_PATH), examplesOutUri());
  });

  test("Can open a Quarto document", async function () {
    const { editor } = await openAndShowExamplesOutTextDocument("hello.qmd");

    assert.strictEqual(editor?.document.languageId, "quarto");
    assert.strictEqual(isQuartoDoc(editor?.document), true);
  });

  // Note: this test runs after the previous test, so `hello.qmd` can already be touched by the previous
  //       test. That's okay for this test, but could cause issues if you expect a qmd to look how it
  //       does in `/examples`.
  test("Roundtrip doesn't change hello.qmd", async function () {
    this.timeout(ROUNDTRIP_TIMEOUT);

    const { doc } = await openAndShowExamplesOutTextDocument("hello.qmd");

    const { before, after } = await roundtrip(doc);

    assert.equal(before, after);
  });

  roundtripSnapshotTest('valid-basics.qmd');

  // The Pandoc in pre-release Quarto writes multi-line display math on one line.
  // Unskip these when https://github.com/quarto-dev/quarto-cli/issues/15396 is resolved.
  roundtripSnapshotTest('valid-basics-2.qmd', { skipOnPreRelease: true });

  roundtripSnapshotTest('valid-nesting.qmd', { skipOnPreRelease: true });

  roundtripSnapshotTest('invalid.qmd');

  roundtripSnapshotTest('capsule-leak.qmd');

  roundtripSnapshotTest('attr-equals.qmd');

  // a test to prevent situations like https://github.com/quarto-dev/quarto/issues/845
  test("Can open a non-qmd file normally", async function () {
    const { editor, doc } = await openAndShowExamplesOutTextDocument("hello.lua");

    await editor.edit((editBuilder) => {
      editBuilder.insert(new vscode.Position(0, 0), 'print("hiyo")\n');
    });
    await doc.save();

    await wait(1700); // approximate time to open visual editor, just in case

    assert.strictEqual(
      vscode.window.activeTextEditor?.document.uri.toString(),
      doc.uri.toString(),
      'quarto extension interferes with other files opened in VSCode!'
    );
  });

  roundtripSnapshotTest("nested-checked-list.qmd");
});

/**
 *
 * When the test is run on the dev's machine for the first time, saves the roundtripped file as a snapshot.
 * All subsequent runs of the test compare the roundtripped file to that snapshot.
 *
 * Useful for capturing the behaviour of roundtripping at a point in time and testing against that.
 *
 * @param filename A .qmd file in the examples folder to snapshot test
 * @param options.skipOnPreRelease Skip the test when CI runs it against pre-release Quarto
 */
function roundtripSnapshotTest(filename: string, options: { skipOnPreRelease?: boolean } = {}) {
  const snapshotFileName = `roundtripped-${filename}`;

  test(`Roundtripped ${filename} matches snapshot`, async function () {
    // CI sets QUARTO_CHANNEL (see .github/workflows/test.yaml)
    if (options.skipOnPreRelease && process.env.QUARTO_CHANNEL === "pre-release") {
      this.skip();
    }

    this.timeout(ROUNDTRIP_TIMEOUT);

    const { doc } = await openAndShowExamplesOutTextDocument(filename);

    const { after } = await roundtrip(doc);

    assert.equal(after, await readOrCreateSnapshot(snapshotFileName, after));
  });
}
