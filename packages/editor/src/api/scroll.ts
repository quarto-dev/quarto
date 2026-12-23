/*
 * scroll.ts
 *
 * Copyright (C) 2022-2026 by Posit Software, PBC
 */

import { Transaction } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { findDomRefAtPos, findParentNodeOfTypeClosestToPos } from 'prosemirror-utils';

import zenscroll from 'zenscroll';

import { editingRootNodeClosestToPos, editingRootNode } from './node';

export function scrollIntoView(
  view: EditorView,
  pos: number,
  center = true,
  duration?: number,
  offset?: number,
  onDone?: VoidFunction,
) {
  // resolve position and determine container
  const $pos = view.state.doc.resolve(pos);
  const container = editingRootNodeClosestToPos($pos);

  // if we have a container then do the scroll
  if (container) {
    const schema = view.state.schema;
    const containerEl = view.nodeDOM(container.pos) as HTMLElement;
    const parentList = findParentNodeOfTypeClosestToPos($pos, [schema.nodes.ordered_list, schema.nodes.bullet_list]);
    const parentDiv = schema.nodes.div ? findParentNodeOfTypeClosestToPos($pos, schema.nodes.div) : undefined;
    const resultPos =  (parentList || parentDiv) ? $pos.before(2) : pos;
    const resultNode = findDomRefAtPos(resultPos, view.domAtPos.bind(view))
    if (resultNode) {
      const scrollNode = resultNode instanceof HTMLElement ? resultNode : resultNode.parentElement;
      if (scrollNode) {
        const scroller = zenscroll.createScroller(editorScrollContainer(containerEl), duration, offset);
      if (center) {
        scroller.center(scrollNode, duration, offset, onDone);
      } else {
        scroller.intoView(scrollNode, duration, onDone);
      }
      }
    }
  }
}

export function scrollToPos(view: EditorView, pos: number, duration?: number, offset?: number, onDone?: VoidFunction) {
  const node = view.nodeDOM(pos);
  const scrollNode = node instanceof HTMLElement ? node : node?.parentElement;
  if (scrollNode) {
    const editingRoot = editingRootNode(view.state.selection)!;
    const container = view.nodeDOM(editingRoot.pos) as HTMLElement;
    const scroller = zenscroll.createScroller(editorScrollContainer(container), duration, offset);
    if (duration) {
      scroller.to(scrollNode, duration, onDone);
    } else {
      scroller.to(scrollNode, 0, onDone);
    }
  }
}

export const kPmScrollContainer = 'pm-scroll-container';

export function editorScrollContainer(container: HTMLElement) : HTMLElement {
  return (container.closest(`.${kPmScrollContainer}`)|| container) as HTMLElement;
}

// dispatch a transaction and keep the cursor (or if it's out of sight, the text at the top) at its place on
// the screen. the browser's scroll anchoring can't do this if the transaction changes the doc in several
// places, because prosemirror then reuses the elements of some blocks for other blocks.
export function dispatchWithoutScrolling(view: EditorView, tr: Transaction) {
  const place = ignoreErrors(() => placeOnScreen(view));
  view.dispatch(tr);
  if (place) {
    ignoreErrors(() => {
      // plugins can append changes that tr.mapping doesn't have, but the selection is mapped through them
      const { selection, doc } = view.state;
      const pos = place.atCursor ? selection.from : Math.min(tr.mapping.map(place.pos), doc.content.size);
      place.container.scrollTop += view.coordsAtPos(pos).top - place.top;
    });
  }
}

// the cursor's place on the screen (or if it's out of sight, the place of the text at the top)
function placeOnScreen(view: EditorView) {
  const { selection } = view.state;
  // there is no editing root around the selection if the whole doc is selected. use the body then
  const root = view.nodeDOM(editingRootNode(selection)?.pos ?? 0) as HTMLElement;
  const container = editorScrollContainer(root);
  const { left, width, top, bottom } = container.getBoundingClientRect();
  const cursor = view.coordsAtPos(selection.from);
  const atCursor = cursor.bottom > top && cursor.top < bottom;
  const pos = atCursor
    ? selection.from
    : view.posAtCoords({ left: left + width / 2, top: top + 1 })?.pos ?? selection.from;
  return { container, atCursor, pos, top: view.coordsAtPos(pos).top };
}

// a wrong scroll position is better than a transaction that isn't applied
function ignoreErrors<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch (error) {
    console.warn('Unable to keep the scroll position', error);
    return undefined;
  }
}
