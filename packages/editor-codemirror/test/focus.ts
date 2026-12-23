/// <reference types="vite/client" />

/*
 * Browser regression tests: run `node node_modules/vite/bin/vite.js
 * packages/editor-codemirror/test` from the repository root, then open /focus.html.
 * Real DOM selection and focus behavior are required (not jsdom).
 */
import { Node as ProsemirrorNode, Schema } from "prosemirror-model";
import { AllSelection, EditorState, NodeSelection, TextSelection, Transaction } from "prosemirror-state";
import { DecorationSet, EditorView } from "prosemirror-view";
import { EditorView as CodeMirrorView } from "@codemirror/view";
import { DispatchEvent, ExtensionContext } from "editor";
import { DOMEditorEvents } from "editor/src/api/events";
import { FocusEvent } from "editor/src/api/event-types";
import { Editor } from "editor/src/editor/editor";
import { ExtensionManager } from "editor/src/editor/editor-extensions";
import { codeMirrorExtension } from "../src/index";

const schema = new Schema({ nodes: {
  doc: { content: "block+" },
  text: { group: "inline" },
  paragraph: { group: "block", content: "text*", toDOM: () => ["p", 0] },
  code_block: { group: "block", content: "text*", code: true, toDOM: () => ["pre", 0] },
  blockquote: { group: "block", content: "block+", toDOM: () => ["blockquote", 0] },
} });

function fixture(nested = false, empty = false) {
  const host = document.body.appendChild(document.createElement("div"));
  const outside = host.appendChild(document.createElement("button"));
  outside.textContent = "Outside editor";
  const events = new DOMEditorEvents(host);
  // Only services used by a plain code block are needed; no server is involved.
  const context = {
    events,
    ui: {
      context: { getDocumentPath: () => null, translateText: (text: string) => text },
      prefs: new Proxy({}, { get: (_, key) => () => key === "tabWidth" ? 2 : false }),
    },
    theme: () => ({ darkMode: false, fixedWidthFontSizePt: 12 }),
    find: { decorations: () => DecorationSet.empty },
    options: {}, format: {},
  } as unknown as ExtensionContext;
  const extensions = new ExtensionManager(context);
  extensions.register([codeMirrorExtension({ code_block: { lang: () => null } })]);
  const chunk = schema.node("code_block", null, empty ? [] : schema.text("alpha bravo\ncharlie delta"));
  const doc = schema.node("doc", null, [
    schema.node("paragraph", null, schema.text("prose before")),
    nested ? schema.node("blockquote", null, chunk) : chunk,
    schema.node("paragraph", null, schema.text("prose after")),
  ]);
  const view = new EditorView(host.appendChild(document.createElement("div")), {
    state: EditorState.create({ schema, doc, plugins: extensions.plugins(schema) }),
    dispatchTransaction(tr) {
      view.updateState(view.state.apply(tr));
      events.emit(DispatchEvent, tr);
    },
  });
  const cm = CodeMirrorView.findFromDOM(host.querySelector(".cm-content") as HTMLElement)!;
  let outerFocus = 0;
  view.dom.addEventListener("focus", () => outerFocus++);
  const focusedDocs: (typeof doc | undefined)[] = [];
  const unsubscribeFocus = events.subscribe(FocusEvent, detail => focusedDocs.push(detail));
  // Exercise the actual public focus implementation without initializing Pandoc.
  const focus = () => Editor.prototype.focus.call({ view, extensions,
    emitEvent: events.emit.bind(events) } as unknown as Editor);
  // apply changes (from the end of the doc to its start) like an edit made outside the editor
  const editOutside = (...changes: Array<[from: number, to: number, nodes: ProsemirrorNode[]]>) => {
    const tr = view.state.tr;
    changes.forEach(([from, to, nodes]) => tr.replaceWith(from, to, nodes));
    (Editor.prototype as unknown as { dispatchExternalEdit: (tr: Transaction) => void })
      .dispatchExternalEdit.call({ view, extensions, focus }, tr);
  };
  return { view, cm, outside, focus, extensions, host, editOutside, start: nested ? 16 : 15,
    outerFocus: () => outerFocus,
    focusedDocs,
    destroy: () => { unsubscribeFocus(); view.destroy(); host.remove(); },
  };
}

function assert(value: boolean, message: string) {
  if (!value) throw new Error(message);
}
// the chunk that has the focus, with '|' at its cursor
function assertCursor(f: { host: HTMLElement }, text: string, lineWithCursor: string) {
  const content = document.activeElement?.closest<HTMLElement>(".cm-content");
  assert(!!content && f.host.contains(content), "no chunk has the focus");
  const { doc, selection } = CodeMirrorView.findFromDOM(content!)!.state;
  const { from, text: line } = doc.lineAt(selection.main.head);
  const column = selection.main.head - from;
  const actual = `${line.slice(0, column)}|${line.slice(column)}`;
  assert(doc.toString() === text, `the focus is in the chunk "${doc}"`);
  assert(actual === lineWithCursor, `the cursor is at "${actual}"`);
}
const settle = () => new Promise(resolve => setTimeout(resolve, 100));
const results: string[] = [];

async function run() {
  for (const [name, anchor, head, nested, empty] of [
    ["middle", 7, 7, false, false],
    ["start", 0, 0, false, false],
    ["end", 24, 24, false, false],
    ["forward selection", 3, 10, false, false],
    ["backward selection", 10, 3, false, false],
    ["nested chunk", 7, 7, true, false],
    ["empty chunk", 0, 0, false, true],
  ] as const) {
    const f = fixture(nested, empty);
    try {
      f.outside.focus();
      f.view.dispatch(f.view.state.tr.setSelection(TextSelection.create(
        f.view.state.doc, f.start + anchor, f.start + head)));
      f.focus();
      await settle();
      f.outside.focus();
      f.focus();
      await settle();
      assert(f.cm.hasFocus, `${name}: code editor did not regain focus`);
      assert(f.cm.state.selection.main.anchor === anchor && f.cm.state.selection.main.head === head,
        `${name}: selection changed`);
      assert(f.outerFocus() === 0, `${name}: outer editor received focus during restoration`);
      assert(f.focusedDocs.length === 2 && f.focusedDocs.every(doc => doc === f.view.state.doc),
        `${name}: FocusEvent did not fire with the document on both focus calls`);
      results.push(`PASS ${name}`);
    } finally { f.destroy(); }
  }
  for (const name of ["prose", "cross-block selection", "node selection", "whole document"]) {
    const f = fixture();
    try {
      const doc = f.view.state.doc;
      const selection = name === "prose" ? TextSelection.create(doc, 3) :
        name === "cross-block selection" ? TextSelection.create(doc, 3, f.start + 7) :
        name === "node selection" ? NodeSelection.create(doc, f.start - 1) : new AllSelection(doc);
      if (name === "prose") {
        f.view.dispatch(f.view.state.tr.setSelection(selection));
        f.focus();
        assert(f.view.hasFocus(), "prose: editor did not regain focus");
      } else {
        // Verify routing without invoking unrelated cross-block/node selection behavior.
        let fallback = false;
        const view = {
          state: EditorState.create({ schema, doc, selection }),
          focus: () => { fallback = true; },
        } as unknown as EditorView;
        Editor.prototype.focus.call({ view, extensions: f.extensions } as unknown as Editor);
        assert(fallback, `${name}: existing focus path was bypassed`);
      }
      results.push(`PASS ${name} fallback`);
    } finally { f.destroy(); }
  }
  // the chunk is at f.start - 1, and its text is "alpha bravo\ncharlie delta"
  const code = (text: string) => schema.node("code_block", null, schema.text(text));
  const prose = (text: string) => schema.node("paragraph", null, schema.text(text));
  const outsideEdits: Array<[string, (f: ReturnType<typeof fixture>) => void]> = [
    ["another line of the chunk changes", f => {
      f.editOutside([f.start, f.start + 5, [schema.text("changed")]]);
      assertCursor(f, "alpha bravo\ncharlie delta".replace("alpha", "changed"), "charlie| delta");
    }],
    ["a chunk is inserted before and prose changes after", f => {
      f.editOutside([f.start + 26, f.start + 39, [prose("changed after")]], [f.start - 1, f.start - 1, [code("inserted")]]);
      assertCursor(f, "alpha bravo\ncharlie delta", "charlie| delta");
    }],
    ["the chunk is removed", f => {
      f.editOutside([f.start - 1, f.start + 26, []]);
      assert(f.view.hasFocus(), "the editor lost focus");
    }],
    ["the window doesn't have the focus until later", f => {
      document.hasFocus = () => false;
      let focused = 0;
      f.host.addEventListener("focusin", () => focused++);
      try {
        f.editOutside([f.start + 26, f.start + 39, [prose("changed after")]], [f.start - 1, f.start - 1, [code("inserted")]]);
        assert(focused === 0, "the editor took the focus from another window");
      } finally {
        delete (document as Partial<Document>).hasFocus;
      }
      window.dispatchEvent(new Event("focus"));
      assertCursor(f, "alpha bravo\ncharlie delta", "charlie| delta");
    }],
    ["the focus is outside the editor", f => {
      f.outside.focus();
      f.editOutside([f.start, f.start + 5, [schema.text("changed")]]);
      assert(document.activeElement === f.outside, "the editor took the focus");
    }],
  ];
  const failures: string[] = [];
  for (const [name, check] of outsideEdits) {
    const f = fixture();
    try {
      f.focus();
      f.cm.focus();
      // the user puts the cursor after "charlie"
      f.cm.dispatch({ selection: { anchor: 19 } });
      await settle();
      check(f);
      results.push(`PASS outside edit: ${name}`);
    } catch (error) {
      failures.push(`FAIL outside edit: ${name}: ${(error as Error).message}`);
    } finally { f.destroy(); }
  }
  document.querySelector("#results")!.textContent = [...results, ...failures].join("\n");
  document.documentElement.dataset.result = failures.length ? "failed" : "passed";
}
run().catch(error => {
  document.querySelector("#results")!.textContent = [...results, `FAIL ${error.stack}`].join("\n");
  document.documentElement.dataset.result = "failed";
});
