/*
 * scroll.test.ts
 *
 * Copyright (C) 2026 by Posit Software, PBC
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { Schema } from 'prosemirror-model';
import { EditorState, Plugin, TextSelection, Transaction } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';

import { dispatchWithoutScrolling } from '../src/api/scroll';

const schema = new Schema({
  nodes: {
    doc: { content: 'body notes' },
    body: { content: 'paragraph+' },
    notes: { content: 'note*' },
    note: { content: 'paragraph+' },
    paragraph: { content: 'text*' },
    text: {},
  },
});

const paragraph = (text: string) => schema.node('paragraph', null, [schema.text(text)]);

// like the footnote plugin, removes the notes in a transaction of its own when the body changes
const removeNotes = new Plugin({
  appendTransaction: (transactions, _oldState, { doc, tr }) => {
    const notes = doc.lastChild!;
    const start = doc.content.size - notes.nodeSize + 1;
    return transactions.some(({ docChanged }) => docChanged) && notes.childCount
      ? tr.delete(start, start + notes.content.size)
      : null;
  },
});

// a view of the paragraphs 'one' and 'two' and a note. each position is 10 pixels below the one before it
function openView({ plugins = [] as Plugin[], canMeasure = true } = {}) {
  const container = {
    scrollTop: 0,
    closest: () => null,
    getBoundingClientRect: () => ({ left: 0, width: 100, top: 0, bottom: 1000 }),
  };
  const view = {
    state: EditorState.create({
      doc: schema.node('doc', null, [
        schema.node('body', null, [paragraph('one'), paragraph('two')]),
        schema.node('notes', null, [schema.node('note', null, [paragraph('a long note')])]),
      ]),
      plugins,
    }),
    nodeDOM: () => container,
    coordsAtPos: (pos: number) => {
      if (!canMeasure) {
        throw new Error('no layout');
      }
      view.state.doc.resolve(pos);
      const top = pos * 10 - container.scrollTop;
      return { top, bottom: top + 10 };
    },
    posAtCoords: () => null,
    dispatch: (tr: Transaction) => {
      view.state = view.state.apply(tr);
    },
  };
  const select = (from: number, to = from) =>
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));
  const insertAtStart = () =>
    dispatchWithoutScrolling(view as unknown as EditorView, view.state.tr.insert(1, paragraph('new')));
  return { container, select, insertAtStart, text: () => view.state.doc.textContent, size: () => view.state.doc.content.size };
}

test('the cursor stays at its place on the screen', () => {
  const { container, select, insertAtStart, text } = openView();
  select(8);
  insertAtStart();
  assert.equal(text(), 'newonetwoa long note');
  assert.equal(container.scrollTop, 50);
});

test('a transaction is applied while the whole document is selected', () => {
  const { select, insertAtStart, text, size } = openView();
  select(0, size());
  insertAtStart();
  assert.equal(text(), 'newonetwoa long note');
});

test('a transaction is applied when a plugin then removes the note with the cursor', () => {
  const { select, insertAtStart, text, size } = openView({ plugins: [removeNotes] });
  select(size() - 4);
  insertAtStart();
  assert.equal(text(), 'newonetwo');
});

test('a transaction is applied if the view cannot be measured', () => {
  const { select, insertAtStart, text } = openView({ canMeasure: false });
  select(8);
  insertAtStart();
  assert.equal(text(), 'newonetwoa long note');
});
