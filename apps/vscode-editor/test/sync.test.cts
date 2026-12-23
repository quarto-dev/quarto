/*
 * sync.test.cts
 *
 * Copyright (C) 2026 by Posit Software, PBC
 *
 * Replays edits, saves and outside edits against the sync code of both the extension host and
 * the visual editor, on a simulated clock. The document and the editor are stand-ins: messages
 * and conversions to and from markdown take time, and the document follows VS Code's rules for
 * edits from an extension.
 */

import { beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";

import { jsonRpcPostMessageRequestTransport } from "core";
import {
  Prefs,
  VSC_VE_ApplyExternalEdit,
  VSC_VE_GetMarkdownFromState,
  VSC_VE_Init,
  VSC_VE_PrefsChanged
} from "editor-types";
import { Node as ProsemirrorNode, Schema } from "prosemirror-model";
import { EditorState, TextSelection } from "prosemirror-state";

import { externalEditTransaction } from "../../../packages/editor/src/editor/editor-external-edit";
import { editorSyncManager } from "../../vscode/src/providers/editor/sync";
import { syncEditorToHost } from "../src/sync";
import { UpdateEvent, prefs, window as vscodeWindow } from "./stubs.cts";

const kMessageDelay = 20;
const kConversionDelay = 80;
const kWillSaveTimeout = 1500;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// let simulated time pass
async function pass(ms: number) {
  for (let i = 0; i < ms; i += 10) {
    mock.timers.tick(10);
    await new Promise(resolve => setImmediate(resolve));
  }
}

let warnings: string[] = [];

beforeEach(() => {
  mock.timers.reset();
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  warnings = [];
  vscodeWindow.showWarningMessage = message => warnings.push(message);
  prefs.markdownWrap = "none";
});

// the stand-in editor has paragraphs only. like pandoc, it drops empty paragraphs and the
// spaces at the end of a paragraph when it writes markdown
const schema = new Schema({
  nodes: {
    doc: { content: "body" },
    body: { content: "paragraph+" },
    paragraph: { content: "text*" },
    text: {},
  },
});
const paragraphs = (doc: ProsemirrorNode) => doc.firstChild!.children.map(node => node.textContent);
const readMarkdown = (markdown: string) => {
  const blocks = markdown.split(/(?:\r?\n){2,}/).map(text => text.trim()).filter(text => text);
  const nodes = (blocks.length ? blocks : [""]).map(text => schema.node("paragraph", null, text ? schema.text(text) : []));
  return schema.node("doc", null, [schema.node("body", null, nodes)]);
};
const writeMarkdown = (doc: ProsemirrorNode) =>
  paragraphs(doc).map(text => text.trim()).filter(text => text).join("\n\n");

interface Options {
  eol?: string;
  insertFinalNewline?: boolean;
}

async function openEditor(content: string[], options: Options = {}) {
  const eol = options.eol || "\n";
  const lines = (text: string) => text.split(eol).filter(line => line);

  // the document as VS Code has it, and as the extension host sees it a little later
  const main = { text: content.join(eol + eol) + (options.insertFinalNewline ? eol : ""), version: 1 };
  const seen = { ...main };
  let writes = 0;
  const setText = (text: string) => {
    main.text = text.replace(/\r?\n/g, eol);
    main.version++;
    const { ...changed } = main;
    setTimeout(() => {
      Object.assign(seen, changed);
      host.onDocumentChanged();
    }, kMessageDelay);
  };
  const document = {
    fileName: "/project/document.qmd",
    getText: () => seen.text,
    uri: {
      // VS Code rejects an edit if the document changed in the meantime
      write: async (text: string) => {
        const { version } = seen;
        await sleep(kMessageDelay);
        const accepted = version === main.version;
        if (accepted) {
          writes++;
          setText(text);
        }
        await sleep(kMessageDelay);
        return accepted;
      },
    },
  };

  // the visual editor. conversions take the next of the given delays, if any
  const conversions = { delays: [] as number[], failing: false, unsupported: false, running: 0, mostRunning: 0 };
  const convert = async <T>(result: () => T) => {
    conversions.mostRunning = Math.max(conversions.mostRunning, ++conversions.running);
    await sleep(conversions.delays.shift() ?? kConversionDelay);
    conversions.running--;
    if (conversions.failing) {
      throw new Error("conversion failed");
    }
    return result();
  };
  let state = EditorState.create({ schema });
  let onUpdate = () => { /* set when the editor subscribes */ };
  let loadError: unknown;
  let replaced = 0;
  const editor = {
    setMarkdown: async (markdown: string, _options: unknown, _emitUpdate: boolean, canApply?: () => boolean) => {
      const doc = await convert(() => readMarkdown(markdown));
      if (!canApply) {
        state = EditorState.create({ doc });
      } else if (canApply()) {
        const tr = externalEditTransaction(state, readMarkdown(writeMarkdown(state.doc)), doc);
        replaced += tr.docChanged ? 1 : 0;
        state = state.apply(tr);
      } else {
        return null;
      }
      if (conversions.unsupported) {
        loadError = new Error("unsupported content");
        return null;
      }
      return { canonical: writeMarkdown(state.doc) };
    },
    getStateJson: () => state.toJSON(),
    getMarkdownFromStateJson: ({ doc }: { doc: object }) => convert(() => writeMarkdown(ProsemirrorNode.fromJSON(schema, doc))),
    subscribe: (event: string, handler: () => void) => {
      if (event === UpdateEvent) {
        onUpdate = handler;
      }
    },
    onLoadFailed: (error: unknown) => { loadError = error; },
    focus: () => { /* no focus */ },
    applyTheme: () => { /* no theme */ },
    setMaxContentWidth: () => { /* no width */ },
  };

  // messages between them
  const later = (deliver: () => void) => { setTimeout(deliver, kMessageDelay); };
  const toHost: Array<(data: unknown) => void> = [];
  const toWebview: Array<(event: { data: unknown }) => void> = [];
  let dialogOpen = false;
  Object.assign(globalThis, {
    window: {
      addEventListener: (_type: string, listener: () => void) => toWebview.push(listener),
    },
    document: { querySelector: () => (dialogOpen ? {} : null) },
  });
  const { request } = jsonRpcPostMessageRequestTransport({
    postMessage: data => later(() => toWebview.forEach(listener => listener({ data: structuredClone(data) }))),
    onMessage: handler => toHost.push(handler),
  });
  const host = editorSyncManager(
    document as never,
    {
      init: (markdown: string) => request(VSC_VE_Init, [markdown]),
      getMarkdownFromState: (json: unknown) => request(VSC_VE_GetMarkdownFromState, [json]),
      applyExternalEdit: (markdown: string) => request(VSC_VE_ApplyExternalEdit, [markdown]),
    } as never,
    request
  );
  await syncEditorToHost(
    editor as never,
    { notifyImageChanged: () => { /* no images */ } },
    {
      vscode: { postMessage: (data: unknown) => later(() => toHost.forEach(handler => handler(structuredClone(data)))) },
      onEditorUpdated: async (json: unknown) => later(() => host.onVisualEditorChanged(structuredClone(json))),
      flushEditorUpdates: async () => later(() => host.flushPendingUpdates()),
      onEditorReady: async () => { /* loaded below */ },
    } as never,
    {} as never,
    () => { /* no theme */ }
  );
  const loading = host.init();
  await pass(500);
  await loading;
  writes = 0;

  return {
    conversions,
    // type at the cursor
    type: (text: string) => {
      state = state.apply(state.tr.insertText(text));
      onUpdate();
    },
    pressEnter: () => {
      state = state.apply(state.tr.split(state.selection.from));
      onUpdate();
    },
    deleteAll: () => {
      state = state.apply(state.tr.delete(1, state.doc.content.size - 1));
      onUpdate();
    },
    // put the cursor at the end of a paragraph (counting from 0)
    clickAtEnd: (index: number) => {
      let end = 1;
      state.doc.firstChild!.children.slice(0, index + 1).forEach(node => { end += node.nodeSize; });
      state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, end - 1)));
    },
    // a tool changes the file, and VS Code loads the change
    editOutside: (edit: (paragraphs: string[]) => string[]) => {
      setText(edit(lines(main.text)).join("\n\n") + (main.text.endsWith(eol) ? "\n" : ""));
    },
    // VS Code drops the edits of a save after a while, or if the document changed in the meantime
    save: async () => {
      const { version } = seen;
      const edits = await Promise.race([host.onDocumentSaving(), sleep(kWillSaveTimeout)]);
      if (edits?.length && version === main.version) {
        setText(edits[0].newText);
      }
      if (options.insertFinalNewline && !main.text.endsWith(eol)) {
        setText(main.text + eol);
      }
      later(() => later(() => host.onDocumentSaved()));
    },
    poll: () => host.flushPendingUpdates(),
    openDialog: () => { dialogOpen = true; },
    closeDialog: () => { dialogOpen = false; },
    changePrefs: (changed: Partial<Prefs>) => request(VSC_VE_PrefsChanged, [changed]),
    close: () => host.dispose(),
    document: () => lines(main.text),
    documentText: () => main.text,
    // the paragraphs that the editor shows, with '|' at the cursor
    shown: () => paragraphs(state.apply(state.tr.insertText("|")).doc),
    writes: () => writes,
    replaced: () => replaced,
    loadError: () => loadError,
  };
}

type TestEditor = Awaited<ReturnType<typeof openEditor>>;

// type a character every 150 ms
async function typeFor(editor: TestEditor, ms: number) {
  for (let i = 0; i < ms; i += 150) {
    editor.type("x");
    await pass(150);
  }
}

const append = (text: string) => (content: string[]) => [...content, text];
const replaceLast = (text: string) => (content: string[]) => [...content.slice(0, -1), text];

test("an outside edit is shown, and the cursor stays in its text", async () => {
  const editor = await openEditor(["one", "two", "three"]);
  editor.clickAtEnd(1);
  editor.editOutside(content => ["zero", ...content, "four"]);
  await pass(3000);
  assert.deepEqual(editor.shown(), ["zero", "one", "two|", "three", "four"]);
  assert.deepEqual(editor.document(), ["zero", "one", "two", "three", "four"]);
  assert.equal(editor.writes(), 0);
});

test("the last of several outside edits in a row is shown", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.clickAtEnd(0);
  for (let i = 0; i < 6; i++) {
    editor.editOutside(append(`edit ${i}`));
    await pass(300);
  }
  await pass(3000);
  assert.deepEqual(editor.shown(), ["one|", "two", ...[0, 1, 2, 3, 4, 5].map(i => `edit ${i}`)]);
});

test("typing goes on after an outside edit", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.clickAtEnd(1);
  editor.editOutside(content => ["zero", ...content]);
  await pass(3000);
  editor.type(", typed");
  await pass(3000);
  assert.deepEqual(editor.document(), ["zero", "one", "two, typed"]);
});

// when the visual editor has edits that aren't in the document yet, these win
for (const [name, typedAt] of [
  ["just before the outside edit", -200],
  ["just as the outside edit is sent to the visual editor", 30],
  ["during the delay before the outside edit is applied", 500],
  ["while the outside edit is converted", 1100],
] as const) {
  test(`text typed ${name} is kept`, async () => {
    const editor = await openEditor(["one", "two"]);
    editor.clickAtEnd(0);
    await pass(1600);
    if (typedAt < 0) {
      editor.type(", typed");
      await pass(-typedAt);
    }
    editor.editOutside(append("three"));
    if (typedAt >= 0) {
      await pass(typedAt);
      editor.type(", typed");
    }
    await pass(5000);
    assert.deepEqual(editor.shown(), ["one, typed|", "two"]);
    assert.deepEqual(editor.document(), ["one, typed", "two"]);
  });
}

test("text typed steadily through saves and an outside edit is kept", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.clickAtEnd(0);
  await typeFor(editor, 1000);
  void editor.save();
  await typeFor(editor, 750);
  editor.editOutside(append("three"));
  await typeFor(editor, 600);
  void editor.save();
  await typeFor(editor, 900);
  await pass(5000);
  assert.deepEqual(editor.document(), ["one" + "x".repeat(22), "two"]);
  assert.deepEqual(editor.shown(), ["one" + "x".repeat(22) + "|", "two"]);
});

// writes that VS Code drops, or that finish in a different order than they started
test("text typed before a slow save is written although VS Code drops the save's edits", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.clickAtEnd(0);
  editor.type(", typed");
  await pass(100);
  editor.conversions.delays = [2000];
  void editor.save();
  await pass(8000);
  assert.deepEqual(editor.document(), ["one, typed", "two"]);
  editor.editOutside(append("three"));
  await pass(3000);
  assert.deepEqual(editor.shown(), ["one, typed|", "two", "three"]);
});

test("newer text is kept when a slow poll finishes after a save", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.clickAtEnd(0);
  editor.type(", typed");
  await pass(100);
  editor.conversions.delays = [800, 50];
  void editor.poll();
  await pass(100);
  editor.type(" more");
  await pass(100);
  void editor.save();
  await pass(6000);
  assert.deepEqual(editor.document(), ["one, typed more", "two"]);
  assert.deepEqual(editor.shown(), ["one, typed more|", "two"]);
});

test("newer text is kept when a slow save finishes after a poll", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.clickAtEnd(0);
  editor.type(", typed");
  await pass(100);
  editor.conversions.delays = [600, 50];
  void editor.save();
  await pass(100);
  editor.type(" more");
  await pass(100);
  void editor.poll();
  await pass(6000);
  assert.deepEqual(editor.document(), ["one, typed more", "two"]);
  assert.deepEqual(editor.shown(), ["one, typed more|", "two"]);
});

test("a visual edit is written once, and an outside edit after it is shown, in a file with CRLF line endings", async () => {
  const editor = await openEditor(["one", "two"], { eol: "\r\n" });
  editor.clickAtEnd(0);
  editor.type(", typed");
  await pass(9000);
  assert.equal(editor.writes(), 1);
  assert.equal(editor.documentText(), "one, typed\r\n\r\ntwo");
  editor.editOutside(append("three"));
  await pass(5000);
  assert.deepEqual(editor.shown(), ["one, typed|", "two", "three"]);
  assert.deepEqual(editor.document(), ["one, typed", "two", "three"]);
});

test("deleting all content empties the document, and an outside edit after it is shown", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.deleteAll();
  await pass(3000);
  assert.equal(editor.documentText(), "");
  editor.editOutside(() => ["three"]);
  await pass(3000);
  assert.deepEqual(editor.shown().map(text => text.replace("|", "")), ["three"]);
});

test("the user is told once that visual edits can't be converted, and they are kept", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.clickAtEnd(0);
  editor.conversions.failing = true;
  editor.type(", typed");
  await pass(9000);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /document\.qmd/);
  editor.conversions.failing = false;
  await pass(3000);
  assert.deepEqual(editor.document(), ["one, typed", "two"]);
});

test("a final newline that a save adds doesn't reach the visual editor", async () => {
  const editor = await openEditor(["one", "two"], { insertFinalNewline: true });
  editor.clickAtEnd(1);
  editor.type(", hello ");
  await pass(3000);
  void editor.save();
  await pass(5000);
  assert.equal(editor.documentText(), "one\n\ntwo, hello\n");
  assert.equal(editor.replaced(), 0);
  editor.type("world");
  await pass(3000);
  assert.deepEqual(editor.document(), ["one", "two, hello world"]);
});

test("an outside edit that gives the same doc replaces nothing", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.clickAtEnd(1);
  editor.type(" ");
  await pass(3000);
  editor.editOutside(([first, second]) => [first, `  ${second}`]);
  await pass(3000);
  assert.equal(editor.replaced(), 0);
  assert.deepEqual(editor.shown(), ["one", "two |"]);
});

test("a space and a new paragraph that are being typed survive an outside edit elsewhere", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.clickAtEnd(0);
  editor.type(", hello ");
  await pass(3000);
  editor.editOutside(replaceLast("two, edited"));
  await pass(3000);
  editor.type("world");
  editor.pressEnter();
  await pass(3000);
  editor.editOutside(replaceLast("two, edited again"));
  await pass(3000);
  editor.type("new");
  await pass(3000);
  assert.deepEqual(editor.document(), ["one, hello world", "new", "two, edited again"]);
});

test("the newest outside edit is shown when it arrives while an older one is converted", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.clickAtEnd(0);
  // the second conversion starts before the first one is complete
  editor.conversions.delays = [1500, 1500];
  editor.editOutside(append("three"));
  await pass(1200);
  editor.editOutside(append("four"));
  await pass(6000);
  assert.deepEqual(editor.shown(), ["one|", "two", "three", "four"]);
  editor.type(", typed");
  await pass(3000);
  assert.deepEqual(editor.document(), ["one, typed", "two", "three", "four"]);
});

test("an outside edit waits until a dialog closes", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.clickAtEnd(0);
  editor.openDialog();
  editor.editOutside(append("three"));
  await pass(5000);
  editor.editOutside(append("four"));
  await pass(5000);
  assert.deepEqual(editor.shown(), ["one|", "two"]);
  editor.closeDialog();
  await pass(2000);
  assert.deepEqual(editor.shown(), ["one|", "two", "three", "four"]);
});

test("an outside edit waits for a dialog that opens while it is converted", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.clickAtEnd(0);
  editor.conversions.delays = [500];
  editor.editOutside(append("three"));
  await pass(1200);
  editor.openDialog();
  await pass(5000);
  assert.deepEqual(editor.shown(), ["one|", "two"]);
  editor.closeDialog();
  await pass(2000);
  assert.deepEqual(editor.shown(), ["one|", "two", "three"]);
});

test("the change made in a dialog is kept", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.clickAtEnd(0);
  editor.openDialog();
  editor.editOutside(append("three"));
  await pass(5000);
  editor.closeDialog();
  editor.type(", from the dialog");
  await pass(5000);
  assert.deepEqual(editor.shown(), ["one, from the dialog|", "two"]);
  assert.deepEqual(editor.document(), ["one, from the dialog", "two"]);
});

test("the visual editor stops with an error if an outside edit can't be converted", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.conversions.failing = true;
  editor.editOutside(append("three"));
  await pass(3000);
  assert.ok(editor.loadError());
  editor.conversions.failing = false;
  void editor.changePrefs({ markdownWrap: "sentence" });
  await pass(3000);
  assert.deepEqual(editor.document(), ["one", "two", "three"]);
});

test("an outside edit is shown although its first conversion fails", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.conversions.failing = true;
  editor.editOutside(append("three"));
  await pass(1500);
  editor.conversions.failing = false;
  await pass(3000);
  assert.equal(editor.loadError(), undefined);
  assert.deepEqual(editor.shown(), ["|one", "two", "three"]);
});

test("the newest outside edit is shown when it arrives while the conversion of an older one fails", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.conversions.failing = true;
  editor.conversions.delays = [600];
  editor.editOutside(append("three"));
  await pass(1200);
  editor.editOutside(append("four"));
  await pass(600);
  editor.conversions.failing = false;
  await pass(3000);
  assert.equal(editor.loadError(), undefined);
  assert.deepEqual(editor.shown(), ["|one", "two", "three", "four"]);
});

test("text typed while the conversion of an outside edit fails is kept", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.clickAtEnd(0);
  editor.conversions.failing = true;
  editor.conversions.delays = [600];
  editor.editOutside(append("three"));
  await pass(1200);
  editor.type(" typed");
  await pass(600);
  editor.conversions.failing = false;
  await pass(5000);
  assert.equal(editor.loadError(), undefined);
  assert.deepEqual(editor.shown(), ["one typed|", "two"]);
  assert.deepEqual(editor.document(), ["one typed", "two"]);
});

test("nothing is written after an outside edit that the visual editor doesn't support", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.conversions.unsupported = true;
  // the visual editor would write this without the space at the end
  editor.editOutside(append("three "));
  await pass(3000);
  assert.ok(editor.loadError());
  void editor.changePrefs({ markdownWrap: "sentence" });
  await pass(5000);
  assert.equal(editor.writes(), 0);
});

test("an outside edit is shown although a space was typed just before it", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.clickAtEnd(0);
  editor.type(" ");
  await pass(100);
  editor.editOutside(append("three"));
  await pass(5000);
  assert.deepEqual(editor.document(), ["one", "two", "three"]);
  assert.deepEqual(editor.shown(), ["one |", "two", "three"]);
});

test("an outside edit is shown although a space is typed before it is applied", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.clickAtEnd(0);
  editor.editOutside(append("three"));
  await pass(500);
  editor.type(" ");
  await pass(8000);
  assert.deepEqual(editor.document(), ["one", "two", "three"]);
  assert.deepEqual(editor.shown(), ["one |", "two", "three"]);
});

test("a second outside edit is shown although a space was typed after the first", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.clickAtEnd(0);
  // the visual editor would write this without the space at the end
  editor.editOutside(append("three "));
  await pass(4000);
  editor.type(" ");
  await pass(100);
  editor.editOutside(append("four"));
  await pass(5000);
  assert.deepEqual(editor.document(), ["one", "two", "three ", "four"]);
  assert.deepEqual(editor.shown(), ["one |", "two", "three", "four"]);
});

test("an outside edit is shown although it is sent, and a space is typed, while an older one is applied", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.clickAtEnd(0);
  editor.conversions.delays = [600];
  editor.editOutside(append("three"));
  await pass(1550);
  editor.editOutside(append("four"));
  await pass(200);
  editor.type(" ");
  await pass(8000);
  assert.deepEqual(editor.document(), ["one", "two", "three", "four"]);
  assert.deepEqual(editor.shown(), ["one |", "two", "three", "four"]);
});

test("a save keeps an outside edit although a space was typed just before it", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.clickAtEnd(0);
  editor.type(" ");
  await pass(100);
  editor.editOutside(append("three"));
  await pass(100);
  void editor.save();
  await pass(5000);
  assert.deepEqual(editor.document(), ["one", "two", "three"]);
  assert.deepEqual(editor.shown(), ["one |", "two", "three"]);
});

test("text typed before a space is kept when VS Code drops the write of the text", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.clickAtEnd(0);
  editor.type(" typed");
  await pass(100);
  editor.conversions.delays = [1600];
  void editor.save();
  await pass(1000);
  editor.type(" ");
  await pass(8000);
  assert.deepEqual(editor.document(), ["one typed", "two"]);
});

test("a slow conversion of older text doesn't replace newer text in the document", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.clickAtEnd(0);
  editor.type(" older");
  await pass(100);
  editor.conversions.delays = [1500];
  void editor.poll();
  await pass(100);
  editor.type(" newer");
  await pass(100);
  void editor.save();
  await pass(500);
  assert.deepEqual(editor.document(), ["one older newer", "two"]);
  editor.type(" newest");
  editor.conversions.delays = [5000, 5000, 5000];
  for (let i = 0; i < 30; i++) {
    await pass(100);
    assert.deepEqual(editor.document(), ["one older newer", "two"]);
  }
  await pass(10000);
  assert.deepEqual(editor.document(), ["one older newer newest", "two"]);
});

test("a slow conversion from before an outside edit doesn't replace the edit", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.clickAtEnd(0);
  editor.type(" ");
  await pass(100);
  editor.conversions.delays = [6000];
  void editor.poll();
  await pass(100);
  editor.type(" ");
  await pass(100);
  editor.editOutside(append("three"));
  await pass(100);
  void editor.save();
  await pass(5500);
  // still being converted when the first conversion finishes
  editor.conversions.delays = [1000];
  editor.type(" ");
  for (let i = 0; i < 80; i++) {
    await pass(100);
    assert.deepEqual(editor.document(), ["one", "two", "three"]);
  }
  assert.deepEqual(editor.shown(), ["one   |", "two", "three"]);
});

test("polls and saves don't convert the same text more than once at a time", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.clickAtEnd(0);
  editor.type(" typed");
  editor.conversions.delays = [5000];
  editor.conversions.mostRunning = 0;
  await pass(4000);
  void editor.save();
  await pass(4000);
  assert.equal(editor.conversions.mostRunning, 1);
  assert.deepEqual(editor.document(), ["one typed", "two"]);
});

test("a changed markdown setting doesn't write old content over an outside edit", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.editOutside(append("three"));
  await pass(200);
  void editor.changePrefs({ markdownWrap: "sentence" });
  await pass(5000);
  assert.deepEqual(editor.document(), ["one", "two", "three"]);
  assert.deepEqual(editor.shown(), ["|one", "two", "three"]);
});

test("a closed visual editor doesn't write to the document", async () => {
  const editor = await openEditor(["one", "two"]);
  editor.type("typed ");
  await pass(100);
  editor.close();
  editor.editOutside(append("three"));
  await pass(5000);
  assert.deepEqual(editor.document(), ["one", "two", "three"]);
  assert.deepEqual(warnings, []);
});

test("random typing, saves, polls and outside edits lose no typed text", async () => {
  let seed = 1;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  for (let run = 0; run < 100; run++) {
    const editor = await openEditor(["one ", "two"], { eol: ["\n", "\r\n"][random(2)], insertFinalNewline: random(2) === 0 });
    editor.clickAtEnd(0);
    let typed = 0;
    for (let i = 0; i < 30; i++) {
      const action = random(10);
      if (action < 5) {
        editor.type(`t${typed++}.`);
      } else if (action < 7) {
        editor.editOutside(replaceLast(`two o${i}.`));
      } else {
        // some conversions take longer than VS Code waits for a save
        editor.conversions.delays = [random(3) ? 20 + random(400) : 1600 + random(800)];
        void (action < 9 ? editor.save() : editor.poll());
      }
      await pass(50 + random(400));
    }
    await pass(8000);
    editor.conversions.delays = [];
    editor.editOutside(replaceLast("two last."));
    await pass(3000);
    const expected = "one" + Array.from({ length: typed }, (_, i) => `t${i}.`).join("");
    assert.deepEqual(editor.shown().map(text => text.replace("|", "")), editor.document(), `run ${run}`);
    assert.deepEqual(editor.document(), [expected, "two last."], `run ${run}`);
    editor.close();
  }
});

test("random spaces, saves, polls and outside edits lose no outside edit", async () => {
  let seed = 2;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  for (let run = 0; run < 100; run++) {
    const editor = await openEditor(["one", "two"], { eol: ["\n", "\r\n"][random(2)], insertFinalNewline: random(2) === 0 });
    editor.clickAtEnd(0);
    let last = "two";
    for (let i = 0; i < 25; i++) {
      const action = random(10);
      if (action < 4) {
        editor.type(" ");
      } else if (action < 7) {
        // the visual editor would write some of these without the space at the end
        last = `two o${i}.${random(2) ? " " : ""}`;
        editor.editOutside(replaceLast(last));
      } else {
        editor.conversions.delays = [random(3) ? 20 + random(400) : 1600 + random(4000)];
        void (action < 9 ? editor.save() : editor.poll());
      }
      await pass(50 + random(random(4) ? 400 : 2500));
    }
    await pass(16000);
    const trim = (content: string[]) => content.map(text => text.replace("|", "").trim());
    assert.deepEqual(trim(editor.document()), ["one", last.trim()], `run ${run}`);
    assert.deepEqual(trim(editor.shown()), ["one", last.trim()], `run ${run}`);
    editor.close();
  }
});
