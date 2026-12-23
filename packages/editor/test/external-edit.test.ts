/*
 * external-edit.test.ts
 *
 * Copyright (C) 2026 by Posit Software, PBC
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { history, redo, undo } from 'prosemirror-history';
import { Attrs, Node as ProsemirrorNode, Schema } from 'prosemirror-model';
import { EditorState, TextSelection, Transaction } from 'prosemirror-state';

import { externalEditTransaction } from '../src/editor/editor-external-edit';

// the structure of the editor's docs, including the ids that are generated when a doc is read
const schema = new Schema({
  nodes: {
    doc: { content: 'body notes' },
    body: { content: 'block+' },
    notes: { content: 'block*' },
    paragraph: { group: 'block', content: 'inline*' },
    heading: { group: 'block', content: 'inline*', attrs: { navigation_id: { default: null }, level: { default: 1 } } },
    div: { group: 'block', content: 'block+', attrs: { title: { default: null } } },
    ordered: { group: 'block', content: 'block+' },
    table: { group: 'block', content: 'inline*', attrs: { width: { default: null }, colpercents: { default: null }, align: { default: null } } },
    text: { group: 'inline' },
  },
});

let ids = 0;

// one block per line: '# ' and '## ' start a heading, '= ' a table, '=> ' a table with an alignment, and '> '
// puts a paragraph in a div ('>title> ' in a div with a title, and '1. ' in an ordered list)
function readDoc(lines: string[], tableAttrs: Attrs = { colpercents: [1] }) {
  const paragraph = (text: string) => schema.node('paragraph', null, text ? [schema.text(text)] : []);
  const blocks: ProsemirrorNode[] = [];
  let quoted: ProsemirrorNode[] = [];
  let quotePrefix: string | undefined;
  for (const line of [...lines, null]) {
    const prefix = line?.match(/^(>(\w+>)?|1\.) /)?.[0];
    if (quoted.length && prefix !== quotePrefix) {
      blocks.push(quotePrefix === '1. '
        ? schema.node('ordered', null, quoted)
        : schema.node('div', { title: quotePrefix!.slice(1, -2) || null }, quoted));
      quoted = [];
    }
    if (prefix) {
      quotePrefix = prefix;
      quoted.push(paragraph(line!.slice(prefix.length)));
      continue;
    }
    const [, marker, text] = line?.match(/^(#+|=>?) (.*)$/) ?? [];
    if (marker?.startsWith('#')) {
      blocks.push(schema.node('heading', { navigation_id: String(ids++), level: marker.length }, [schema.text(text)]));
    } else if (marker) {
      blocks.push(schema.node('table', { ...tableAttrs, align: marker === '=>' ? 'right' : null }, [schema.text(text)]));
    } else if (line !== null) {
      blocks.push(paragraph(line));
    }
  }
  return schema.node('doc', null, [schema.node('body', null, blocks), schema.node('notes')]);
}

function prefix({ type, attrs }: ProsemirrorNode) {
  switch (type.name) {
    case 'heading': return '#'.repeat(attrs.level) + ' ';
    case 'table': return attrs.align ? '=> ' : '= ';
    case 'div': return attrs.title ? `>${attrs.title}> ` : '> ';
    case 'ordered': return '1. ';
    default: return '';
  }
}

function lines(doc: ProsemirrorNode) {
  const result: string[] = [];
  doc.firstChild!.forEach(block => {
    if (!block.inlineContent) {
      block.forEach(child => result.push(prefix(block) + child.textContent));
    } else {
      result.push(prefix(block) + block.textContent);
    }
  });
  return result;
}

// markdown can't hold spaces at the end of a paragraph and empty paragraphs
const asRead = (doc: ProsemirrorNode) => readDoc(lines(doc).map(line => line.trimEnd()).filter(line => line));

// an editor with the cursor at '|' (or with the text between two '|' selected)
function editor(...content: string[]) {
  const doc = readDoc(content.map(line => line.replaceAll('|', '')), { width: 500 });
  const marked = readDoc(content);
  const cursors: number[] = [];
  marked.descendants((node, pos) => {
    for (let i = node.text?.indexOf('|') ?? -1; i >= 0; i = node.text!.indexOf('|', i + 1)) {
      cursors.push(pos + i - cursors.length);
    }
  });
  let state = EditorState.create({
    doc,
    selection: TextSelection.create(doc, cursors[0], cursors[cursors.length - 1]),
    plugins: [history()],
  });
  const dispatch = (tr: Transaction) => (state = state.apply(tr));
  return {
    type: (text: string) => dispatch(state.tr.insertText(text)),
    pressEnter: () => dispatch(state.tr.split(state.selection.from)),
    undo: () => undo(state, dispatch),
    redo: () => redo(state, dispatch),
    editOutside: (...edited: string[]) => {
      const tr = externalEditTransaction(state, asRead(state.doc), readDoc(edited));
      dispatch(tr.setMeta('addToHistory', false));
      return tr;
    },
    tableWidth: () => state.doc.firstChild!.children.find(node => node.type.name === 'table')?.attrs.width,
    // lines of the doc, with '|' at both ends of the selection
    lines: () => {
      const { from, to, empty } = state.selection;
      const tr = state.tr.insertText('|', to);
      return lines(empty ? tr.doc : tr.insertText('|', from).doc);
    },
  };
}

test('the cursor stays in its text when paragraphs around it change', () => {
  const view = editor('# Title', 'one', 'two', 'thr|ee', 'four', 'five');
  view.editOutside('# Title', 'new', 'one', 'two', 'three', 'four, edited');
  assert.deepEqual(view.lines(), ['# Title', 'new', 'one', 'two', 'thr|ee', 'four, edited']);
});

test('the cursor stays in its text when every paragraph changes', () => {
  const view = editor('fig. 1', 'see fig. 2 |and', 'fig. 3');
  view.editOutside('figure 1', 'see figure 2 and', 'figure 3');
  assert.deepEqual(view.lines(), ['figure 1', 'see figure 2 |and', 'figure 3']);
});

test('the cursor stays in its text when paragraphs around it in a div change', () => {
  const view = editor('> one', '> t|wo', '> three', 'four');
  view.editOutside('> one, edited', '> two', '> three, edited', 'four');
  assert.deepEqual(view.lines(), ['> one, edited', '> t|wo', '> three, edited', 'four']);
});

test('the cursor stays in its text when words on both sides of it in a paragraph change', () => {
  const view = editor('alpha beta gam|ma delta epsilon');
  view.editOutside('first beta gamma delta last');
  assert.deepEqual(view.lines(), ['first beta gam|ma delta last']);
});

for (const [name, content, edited, cursorLine] of [
  ['the title of its div changes', ['>One> te|xt', '>One> more', 'end'], ['>Two> text', '>Two> more', 'end'], '>Two> te|xt'],
  ['the title and the text of its div change', ['>One> te|xt', '>One> more'], ['>Two> text', '>Two> other'], '>Two> te|xt'],
  ['the level of its heading changes', ['# Ti|tle', 'end'], ['## Title', 'end'], '## Ti|tle'],
  ['its heading becomes a paragraph', ['# Ti|tle', 'end'], ['Title', 'end'], 'Ti|tle'],
  ['its div becomes a list', ['> te|xt', '> more', 'end'], ['1. text', '1. more', 'end'], '1. te|xt'],
] as Array<[string, string[], string[], string]>) {
  test(`the cursor stays in its text when ${name}`, () => {
    const view = editor(...content);
    view.editOutside(...edited);
    assert.deepEqual(view.lines().filter(line => line.includes('|')), [cursorLine]);
    assert.deepEqual(view.lines().map(line => line.replace('|', '')), edited);
  });
}

test('undo removes what was typed in a div although its title changes', () => {
  const view = editor('>One> text|', 'end');
  view.type(' typed');
  view.editOutside('>Two> text typed', 'end');
  view.undo();
  assert.deepEqual(view.lines(), ['>Two> text|', 'end']);
});

test('a table keeps its width when its alignment changes', () => {
  const view = editor('= table', 'end|');
  view.editOutside('=> table', 'end');
  assert.deepEqual(view.lines(), ['=> table', 'end|']);
  assert.equal(view.tableWidth(), 500);
});

test('the selection is kept', () => {
  const view = editor('one', 'two |words| here', 'three');
  view.editOutside('zero', 'one', 'two words here', '3');
  assert.deepEqual(view.lines(), ['zero', 'one', 'two |words| here', '3']);
});

test('a space at the end of the text being typed is kept', () => {
  const view = editor('one', 'hello|', 'three');
  view.type(' ');
  view.editOutside('one, edited', 'hello', 'three, edited');
  view.type('world');
  assert.deepEqual(view.lines(), ['one, edited', 'hello world|', 'three, edited']);
});

test('a new empty paragraph is kept', () => {
  const view = editor('one', 'two|', 'three');
  view.pressEnter();
  view.editOutside('one', 'two', 'three', 'four');
  view.type('new');
  assert.deepEqual(view.lines(), ['one', 'two', 'new|', 'three', 'four']);
});

test('nothing is replaced if the markdown gives the doc that is shown', () => {
  const view = editor('# Title', 'hello |');
  assert.equal(view.editOutside('# Title', 'hello').docChanged, false);
  assert.deepEqual(view.lines(), ['# Title', 'hello |']);
});

test('only the headings that changed are replaced', () => {
  const view = editor('# One', 'text|', '# Two');
  assert.equal(view.editOutside('# One', 'text', '# Two, edited').steps.length, 1);
});

test('a table that did not change is not replaced', () => {
  const view = editor('= ta|ble', 'two');
  assert.equal(view.editOutside('new', '= table', 'two, edited').steps.length, 2);
  assert.deepEqual(view.lines(), ['new', '= ta|ble', 'two, edited']);
});

test('undo and redo skip the outside edit', () => {
  const view = editor('# Title', 'one|', 'two');
  view.type(' sentence');
  view.editOutside('# Title', 'new', 'one sentence', 'two, edited');
  view.undo();
  assert.deepEqual(view.lines(), ['# Title', 'new', 'one|', 'two, edited']);
  view.undo();
  assert.deepEqual(view.lines(), ['# Title', 'new', 'one|', 'two, edited']);
  view.redo();
  assert.deepEqual(view.lines(), ['# Title', 'new', 'one sentence|', 'two, edited']);
});

test('an outside edit of the paragraph being typed is applied', () => {
  const view = editor('one', 'hello|');
  view.type(' ');
  view.editOutside('one', 'Hello');
  assert.deepEqual(view.lines(), ['one', 'Hello |']);
  view.editOutside('one', 'Hello, there');
  assert.deepEqual(view.lines(), ['one', 'Hello, there|']);
});

test('random edits give the edited doc', () => {
  let seed = 1;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const word = () => ['alpha', 'beta', 'gamma', 'alpha beta', 'beta beta'][random(5)];
  const line = () => ['', '', '# ', '> ', '## ', '>One> ', '1. ', '= ', '=> '][random(9)] + word() + (random(3) ? '' : ' ' + word());
  for (let run = 0; run < 2000; run++) {
    const content = Array.from({ length: 1 + random(8) }, line);
    const edited = [...content];
    for (let i = random(4); i >= 0; i--) {
      const at = random(edited.length);
      edited.splice(at, random(2), ...(random(3) || edited.length === 1 ? [line()] : []));
    }
    // the editor also has spaces and empty paragraphs that markdown can't hold
    const shown = content.flatMap(text => [text + (random(3) ? '' : ' '), ...(random(5) ? [] : [''])]);
    shown[0] = shown[0].replace(/$/, '|');
    const view = editor(...shown);
    view.editOutside(...edited);
    const result = view.lines().map(text => text.replace('|', '').trimEnd()).filter(text => text);
    assert.deepEqual(result, edited, `${JSON.stringify(shown)} edited to ${JSON.stringify(edited)}`);
  }
});
