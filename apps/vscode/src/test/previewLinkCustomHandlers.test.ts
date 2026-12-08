import * as assert from "assert";
import * as vscode from "vscode";
import { PreviewLinkCustomHandlerRegistry } from "../providers/preview/preview-link-custom-handlers";
import { QuartoExtensionApi } from "../api";
import { extension } from "./extension";

suite("Preview link custom handlers", function () {
  test("Routes a link to the handler for its scheme", async function () {
    const registry = new PreviewLinkCustomHandlerRegistry();
    const received: vscode.Uri[] = [];
    registry.register("command", uri => received.push(uri));

    const link = "command:vscode.open?%5B%22file%3A%2F%2F%2Ftmp%2Fa.qmd%22%5D";
    assert.strictEqual(await registry.handle(vscode.Uri.parse(link)), true);
    assert.strictEqual(received.length, 1);
    assert.strictEqual(received[0].path, "vscode.open");
    assert.deepStrictEqual(JSON.parse(received[0].query), ["file:///tmp/a.qmd"]);
  });

  test("Does not handle links without a registered scheme", async function () {
    const registry = new PreviewLinkCustomHandlerRegistry();
    registry.register("command", () => undefined);
    assert.strictEqual(await registry.handle(vscode.Uri.parse("mailto:someone@example.com")), false);
  });

  test("Matches schemes case-insensitively", async function () {
    const registry = new PreviewLinkCustomHandlerRegistry();
    let called = false;
    registry.register("Lab", () => { called = true; });
    assert.strictEqual(await registry.handle(vscode.Uri.parse("LAB:topology")), true);
    assert.strictEqual(called, true);
  });

  test("Rejects reserved, invalid, and duplicate schemes", function () {
    const registry = new PreviewLinkCustomHandlerRegistry();
    for (const scheme of ["http", "https", "file", "vscode", "vscode-insiders", "positron"]) {
      assert.throws(() => registry.register(scheme, () => undefined), /are reserved/);
    }
    assert.throws(() => registry.register("VSCode", () => undefined), /'vscode' scheme are reserved/);
    assert.throws(() => registry.register("not a scheme", () => undefined), /Invalid URI scheme/);
    registry.register("command", () => undefined);
    assert.throws(() => registry.register("command", () => undefined), /already registered/);
  });

  test("Disposing removes the handler and frees the scheme", async function () {
    const registry = new PreviewLinkCustomHandlerRegistry();
    registry.register("command", () => undefined).dispose();
    assert.strictEqual(await registry.handle(vscode.Uri.parse("command:x")), false);
    registry.register("command", () => undefined);
    assert.strictEqual(await registry.handle(vscode.Uri.parse("command:x")), true);
  });

  test("A failing handler still owns the link", async function () {
    const registry = new PreviewLinkCustomHandlerRegistry();
    registry.register("command", () => { throw new Error("boom"); });
    assert.strictEqual(await registry.handle(vscode.Uri.parse("command:x")), true);
  });

  test("The extension API exposes registerPreviewLinkCustomHandler", async function () {
    const ext = extension();
    if (!ext.isActive) {
      await ext.activate();
    }
    const api = ext.exports as QuartoExtensionApi;
    const disposable = api.registerPreviewLinkCustomHandler("quarto-test-scheme", () => undefined);
    assert.throws(() => api.registerPreviewLinkCustomHandler("quarto-test-scheme", () => undefined), /already registered/);
    disposable.dispose();
  });
});
