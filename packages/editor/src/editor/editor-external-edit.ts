/*
 * editor-external-edit.ts
 *
 * Copyright (C) 2026 by Posit Software, PBC
 */

import { diff_match_patch, DIFF_DELETE, DIFF_INSERT } from 'diff-match-patch';

import { Attrs, Fragment, Node as ProsemirrorNode } from 'prosemirror-model';
import { EditorState, Transaction } from 'prosemirror-state';
import { ReplaceStep, StepMap } from 'prosemirror-transform';

// ids and positions that are generated whenever a doc is read
const kGeneratedAttrs = ['navigation_id', 'md_index', 'ref', 'number'];

// sizes in pixels for a table in the editor, and the percentages read from markdown
const kTableSizeAttrs = ['width', 'colwidth', 'colpercents'];

// a range of a doc that is different in another version of the doc
interface DocChange {
  from: number;
  to: number;
  newFrom: number;
  newTo: number;
  // set if the node at 'from' has another type or other attributes in the other version. changes
  // to its content are separate, so that the cursor stays in the node
  markup?: { node: ProsemirrorNode; newNode: ProsemirrorNode };
}

// transaction that applies an edit made outside the editor. it replaces only what the edit
// changed, so that the selection, the scroll position and the undo history stay in place.
//
// markdown can't hold everything that the editor shows (e.g. the space at the end of a paragraph
// that is being typed, or a new empty paragraph). so we don't compare the edited doc with the
// current doc, but with currentAsRead: the current doc as read back from its own markdown.
export function externalEditTransaction(
  state: EditorState,
  currentAsRead: ProsemirrorNode,
  editedDoc: ProsemirrorNode,
): Transaction {
  // apply the changes at their positions in the current doc
  const currentPositions = new StepMap(
    docChanges(currentAsRead, state.doc, [...kGeneratedAttrs, ...kTableSizeAttrs])
      .filter(change => !change.markup)
      .flatMap(({ from, to, newFrom, newTo }) => [from, to - from, newTo - newFrom]),
  );
  const tr = state.tr;
  const applied = applyChanges(tr, docChanges(currentAsRead, editedDoc), editedDoc, change => {
    if (change.markup) {
      const pos = currentPositions.map(change.from);
      return { from: pos, to: pos };
    }
    // replace a space that markdown can't hold if the change is right next to it, but keep an empty paragraph
    const side = (pos: number) => (currentAsRead.resolve(pos).parent.inlineContent ? 1 : -1);
    const from = currentPositions.mapResult(change.from, -side(change.from));
    const to = currentPositions.mapResult(change.to, side(change.to));
    return from.deleted || to.deleted ? undefined : { from: from.pos, to: Math.max(from.pos, to.pos) };
  });
  if (applied) {
    return tr;
  }

  // the edit changed the very content that markdown can't hold, so replace that too
  const fullTr = state.tr;
  if (applyChanges(fullTr, docChanges(state.doc, editedDoc), editedDoc, change => change)) {
    return fullTr;
  }

  // the changes don't fit the schema one by one, so replace the whole body
  return state.tr.replaceWith(1, 1 + state.doc.firstChild!.content.size, editedDoc.firstChild!.content);
}

// apply changes from the end, so that they don't affect the positions of the changes before
// them (returns false if a change can't be applied)
function applyChanges(
  tr: Transaction,
  changes: DocChange[],
  editedDoc: ProsemirrorNode,
  currentRange: (change: DocChange) => { from: number; to: number } | undefined,
) {
  return changes.reverse().every(change => {
    const range = currentRange(change);
    if (!range) {
      return false;
    }
    if (change.markup) {
      return applyMarkup(tr, range.from, change.markup, editedDoc.nodeAt(change.newFrom)!.attrs);
    }
    const step = new ReplaceStep(range.from, range.to, editedDoc.slice(change.newFrom, change.newTo));
    return !tr.maybeStep(step).failed;
  });
}

function applyMarkup(tr: Transaction, pos: number, { node, newNode }: Required<DocChange>['markup'], editedAttrs: Attrs) {
  const current = tr.doc.nodeAt(pos);
  if (current?.type !== node.type) {
    return false;
  }
  // set only the attributes that the edit changed, as markdown can't hold all of them (e.g. the size of a table)
  const attrs: Record<string, unknown> = { ...(newNode.type === node.type ? current.attrs : editedAttrs) };
  for (const name of Object.keys(newNode.attrs)) {
    if (!node.hasMarkup(node.type, { ...node.attrs, [name]: newNode.attrs[name] }, node.marks)) {
      attrs[name] = editedAttrs[name];
    }
  }
  try {
    tr.setNodeMarkup(pos, newNode.type, attrs, newNode.marks);
    return true;
  } catch {
    return false;
  }
}

// changes to the body of a doc (the notes follow from the footnotes in the body)
function docChanges(doc: ProsemirrorNode, newDoc: ProsemirrorNode, ignoredAttrs = kGeneratedAttrs): DocChange[] {
  const [body, newBody] = [doc, newDoc].map(({ firstChild }) => withoutAttrs(firstChild!, ignoredAttrs));
  return contentChanges(body, newBody, 1, 1);
}

// changes to the children of a node, given the positions where its content starts
function contentChanges(node: ProsemirrorNode, newNode: ProsemirrorNode, pos: number, newPos: number): DocChange[] {
  // pair the children that have the same type and text, by comparing strings with one character per child
  const chars = new Map<string, string>();
  const childChars = (parent: ProsemirrorNode) =>
    parent.children.map(child => {
      const key = child.type.name + ' ' + textWithoutSpaces(child);
      chars.set(key, chars.get(key) ?? String.fromCharCode(chars.size));
      return chars.get(key);
    }).join('');
  const diff = new diff_match_patch().diff_main(childChars(node), childChars(newNode));

  // look for changes in each pair, and in the children between the pairs
  const changes: DocChange[] = [];
  let children = node.children;
  let newChildren = newNode.children;
  const compareNext = (count: number, newCount: number) => {
    const nodes = children.slice(0, count);
    const newNodes = newChildren.slice(0, newCount);
    changes.push(...nodesChanges(nodes, newNodes, pos, newPos));
    children = children.slice(count);
    newChildren = newChildren.slice(newCount);
    pos += Fragment.from(nodes).size;
    newPos += Fragment.from(newNodes).size;
  };
  for (let i = 0; i < diff.length; i++) {
    const [type, text] = diff[i];
    if (type === DIFF_DELETE && diff[i + 1]?.[0] === DIFF_INSERT) {
      compareNext(text.length, diff[++i][1].length);
    } else {
      compareNext(type === DIFF_INSERT ? 0 : text.length, type === DIFF_DELETE ? 0 : text.length);
    }
  }
  return changes;
}

// changes to a run of nodes
function nodesChanges(
  nodes: ProsemirrorNode[],
  newNodes: ProsemirrorNode[],
  pos: number,
  newPos: number,
): DocChange[] {
  // compare one to one if possible, so that changes on both sides of the cursor don't include it
  if (nodes.length === newNodes.length && nodes.length > 1) {
    return nodes.flatMap((node, i) => {
      const changes = nodesChanges([node], [newNodes[i]], pos, newPos);
      pos += node.nodeSize;
      newPos += newNodes[i].nodeSize;
      return changes;
    });
  }
  const [node, newNode] = [nodes[0], newNodes[0]];
  if (nodes.length === 1 && newNodes.length === 1 && canKeepContent(node, newNode)) {
    const markup = node.sameMarkup(newNode)
      ? []
      : [{ from: pos, to: pos, newFrom: newPos, newTo: newPos, markup: { node, newNode } }];
    const changes = node.inlineContent
      ? textChanges(node.content, newNode.content, pos + 1, newPos + 1)
      : contentChanges(node, newNode, pos + 1, newPos + 1);
    return [...markup, ...changes];
  }
  return fragmentChanges(Fragment.from(nodes), Fragment.from(newNodes), pos, newPos);
}

// whether the edit can have made newNode from node, rather than have replaced it
function canKeepContent(node: ProsemirrorNode, newNode: ProsemirrorNode) {
  if (node.isLeaf || newNode.isLeaf) {
    return false;
  }
  return node.type === newNode.type || (
    node.inlineContent === newNode.inlineContent &&
    !node.type.spec.code && !newNode.type.spec.code &&
    textWithoutSpaces(node) === textWithoutSpaces(newNode) &&
    newNode.type.validContent(node.content)
  );
}

// changes to the content of a textblock, so that changes on both sides of the cursor don't include it
function textChanges(
  content: Fragment,
  newContent: Fragment,
  pos: number,
  newPos: number,
): DocChange[] {
  const [text, newText] = [content, newContent].map(fragment => fragment.textBetween(0, fragment.size, '', '\ufffc'));
  if (text.length !== content.size || newText.length !== newContent.size) {
    // the positions in the content don't match the characters of its text
    return fragmentChanges(content, newContent, pos, newPos);
  }
  const differ = new diff_match_patch();
  const diff = differ.diff_main(text, newText);
  differ.diff_cleanupSemantic(diff);

  const changes: DocChange[] = [];
  let [from, newFrom] = [0, 0];
  for (let i = 0; i < diff.length; i++) {
    const [type, { length }] = diff[i];
    const to = from + (type === DIFF_INSERT ? 0 : length);
    let newTo = newFrom + (type === DIFF_DELETE ? 0 : length);
    if (type === DIFF_DELETE && diff[i + 1]?.[0] === DIFF_INSERT) {
      newTo += diff[++i][1].length;
    }
    // the same text can still have other marks
    changes.push(...fragmentChanges(content.cut(from, to), newContent.cut(newFrom, newTo), pos + from, newPos + newFrom));
    [from, newFrom] = [to, newTo];
  }
  return changes;
}

// the smallest single change that covers all differences between two fragments
function fragmentChanges(content: Fragment, newContent: Fragment, pos: number, newPos: number): DocChange[] {
  const start = content.findDiffStart(newContent);
  const end = content.findDiffEnd(newContent);
  if (start === null || end === null) {
    return [];
  }
  // the start and the end overlap if the change repeats the text next to it
  const overlap = Math.max(0, start - Math.min(end.a, end.b));
  return [
    { from: pos + start, to: pos + end.a + overlap, newFrom: newPos + start, newTo: newPos + end.b + overlap },
  ];
}

function textWithoutSpaces(node: ProsemirrorNode) {
  return node.textContent.replace(/\s/g, '');
}

function withoutAttrs(node: ProsemirrorNode, ignoredAttrs: string[]): ProsemirrorNode {
  if (node.isText) {
    return node;
  }
  const attrs = { ...node.attrs };
  for (const name of ignoredAttrs) {
    if (name in attrs) {
      attrs[name] = null;
    }
  }
  const children = node.children.map(child => withoutAttrs(child, ignoredAttrs));
  return node.type.create(attrs, children, node.marks);
}
