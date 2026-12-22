/*
 * stubs.cts
 *
 * Copyright (C) 2026 by Posit Software, PBC
 *
 * Stands in for the modules that the sync code imports but that don't load in Node.
 * Preload it with --import.
 */

import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

const stubbed = ["vscode", "editor", "editor-ui", "./theme", "../../core/doc"];

registerHooks({
  resolve: (specifier, context, nextResolve) =>
    stubbed.includes(specifier) && context.parentURL?.includes("/sync.ts")
      ? { url: pathToFileURL(__filename).href, shortCircuit: true }
      : nextResolve(specifier, context),
});

// vscode
export const window = { showWarningMessage: (_message: string) => { /* tests replace this */ } };
export const workspace = { applyEdit: async (edit: WorkspaceEdit) => edit.apply() };
export class WorkspaceEdit {
  public apply = async () => false;
  public replace(document: { write: (text: string) => Promise<boolean> }, _range: unknown, text: string) {
    this.apply = () => document.write(text);
  }
}
export const TextEdit = { replace: (_range: unknown, newText: string) => ({ newText }) };
export class Range { }

// core/doc
export const getWholeRange = () => undefined;

// editor
export const UpdateEvent = "update";
export const StateChangeEvent = "stateChange";

// editor-ui
export const prefs = { markdownWrap: "none" };
export const readPrefsApi = () => prefs;
export const updatePrefsApi = async (_store: unknown, changed: object) => { Object.assign(prefs, changed); };
export const t = (key: string) => key;

// theme
export const editorThemeFromStore = () => ({});
