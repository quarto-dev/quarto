/*
 * external-edit-plugins.test.ts
 *
 * Copyright (C) 2026 by Posit Software, PBC
 *
 * Plugins that react to what the user does must not react to an edit made outside the editor.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { Node as ProsemirrorNode, Schema } from 'prosemirror-model';
import { EditorState, Plugin, TextSelection, Transaction } from 'prosemirror-state';

import { kExternalEditTransaction } from '../src/api/transaction';
import removeSection from '../src/behaviors/remove_section';
import { MathType } from '../src/api/math';

// Node can't load the CSS that the math plugin imports
require.extensions['.css'] = () => undefined;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { mathViewPlugins } = require('../src/marks/math/math-view') as typeof import('../src/marks/math/math-view');

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'text*' },
    heading: { group: 'block', content: 'text*' },
    div: { group: 'block', content: 'block+' },
    bullet_list: { group: 'block', content: 'list_item+' },
    ordered_list: { group: 'block', content: 'list_item+' },
    list_item: { content: 'block+' },
    text: {},
  },
  marks: { math: { attrs: { type: { default: MathType.Inline }, id: { default: 'id' } } } },
});

const paragraph = (...content: ProsemirrorNode[]) => schema.node('paragraph', null, content);
const text = (value: string) => schema.text(value);
const list = () => schema.node('bullet_list', null, [schema.node('list_item', null, [paragraph(text('item'))])]);

function editor(blocks: ProsemirrorNode[], from: number, to = from, plugins: Plugin[] = []) {
  const doc = schema.node('doc', null, blocks);
  return EditorState.create({
    doc,
    selection: TextSelection.create(doc, from, to),
    plugins: [
      ...(removeSection as { plugins: (schema: Schema) => Plugin[] }).plugins(schema),
      ...mathViewPlugins(schema, { docTypes: [] } as never, {} as never, {} as never),
      ...plugins,
    ],
  });
}

const blockTypes = (state: EditorState) => state.doc.children.map(node => node.type.name);
const editOutside = (state: EditorState, tr: Transaction) => state.apply(tr.setMeta(kExternalEditTransaction, true));

test('the empty heading with the cursor stays when an outside edit removes a list', () => {
  const state = editor([schema.node('heading'), list()], 1);
  assert.deepEqual(blockTypes(editOutside(state, state.tr.delete(2, state.doc.content.size))), ['heading']);
});

test('the empty heading with the cursor stays when a plugin removes a list after an outside edit', () => {
  // like the footnote plugin, which removes the note of a footnote that is gone
  const removeList = new Plugin({
    appendTransaction: (_transactions, _oldState, { doc, tr }) => {
      const end = doc.content.size;
      return doc.lastChild!.type.name === 'bullet_list' ? tr.delete(end - doc.lastChild!.nodeSize, end) : null;
    },
  });
  const state = editor([schema.node('heading'), paragraph(text('one')), list()], 1, 1, [removeList]);
  assert.deepEqual(blockTypes(editOutside(state, state.tr.insertText('more ', 3))), ['heading', 'paragraph']);
});

test('the content of a fully selected div stays when an outside edit removes a list', () => {
  const state = editor([schema.node('div', null, [paragraph(text('one')), paragraph(text('two'))]), list()], 2, 10);
  const edited = editOutside(state, state.tr.delete(12, state.doc.content.size));
  assert.equal(edited.doc.textContent, 'onetwo');
});

test('an empty heading is still removed with the section that the user deletes', () => {
  const state = editor([schema.node('heading', null, [text('Title')]), list(), paragraph(text('after'))], 1, 14);
  assert.deepEqual(blockTypes(state.apply(state.tr.deleteSelection())), ['paragraph']);
});

test('the cursor stays next to inline math when an outside edit adds text before it', () => {
  const math = schema.text('$x+y$', [schema.mark('math')]);
  const state = editor([paragraph(math, text(' text'))], 6);
  const edited = editOutside(state, state.tr.insert(0, paragraph(text('a new paragraph'))));
  assert.equal(edited.selection.$from.parentOffset, 5);
});
