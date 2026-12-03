/*
 * options-enter.ts
 *
 * Copyright (C) 2022-2026 by Posit Software, PBC
 */

import {
  ExtensionContext,
  Position,
  Range,
  Selection,
  TextEditor,
  commands,
  window,
  workspace,
} from "vscode";

import { languageBlockAtLine, languageNameFromBlock } from "quarto-core";

import { Command } from "../../core/command";
import { isQuartoDoc } from "../../core/doc";
import { MarkdownEngine } from "../../markdown/engine";
import {
  escapeRegExp,
  kAnyCellOptionRegExp,
  langCommentChars,
  langOptionCommentPattern,
} from "./comment-chars";

// boolean context key that cheaply tells us if the cursor is
// on a line with a known cell option pattern
const kCursorOnAnyCellOptionLineContextKey = "quarto.editor.cursorOnAnyCellOptionLine";

export function activateContinueCellOptionsOnEnter(
  context: ExtensionContext,
  engine: MarkdownEngine
): Command[] {
  activateCursorOnAnyCellOptionLineContextKey(context);
  return [new ContinueCellOptionsOnEnterCommand(engine)];
}

// register watchers for dynamically updating `kCursorOnAnyCellOptionLineContextKey`
function activateCursorOnAnyCellOptionLineContextKey(context: ExtensionContext) {
  let state = false;

  const update = () => {
    const nextState = isCursorOnAnyCellOptionLine(window.activeTextEditor);
    if (state === nextState) {
      // nothing to update
      return;
    }
    // something has changed, update the context key!
    state = nextState;
    commands.executeCommand("setContext", kCursorOnAnyCellOptionLineContextKey, state);
  };

  update();

  context.subscriptions.push(
    // update when active editor changes
    window.onDidChangeActiveTextEditor(update),

    // update when active editor selection changes
    window.onDidChangeTextEditorSelection((event) => {
      if (event.textEditor === window.activeTextEditor) {
        update();
      }
    }),

    // update when active editor content changes
    workspace.onDidChangeTextDocument((event) => {
      if (event.document === window.activeTextEditor?.document) {
        update();
      }
    })
  );
}

// extremely cheap check for determining if we are on a known cell option line.
// this purposefully does NOT parse the doc, it just runs a cheap regex check
// on the cursor's line. the expensive check comes later only after a bunch of
// preconditions are met.
function isCursorOnAnyCellOptionLine(editor: TextEditor | undefined): boolean {
  if (!editor || !isQuartoDoc(editor.document, true)) {
    return false;
  }
  const line = editor.document.lineAt(editor.selection.active.line);
  const text = line.text.slice(line.firstNonWhitespaceCharacterIndex);
  return kAnyCellOptionRegExp.test(text);
}

class ContinueCellOptionsOnEnterCommand implements Command {
  public readonly id = "quarto.continueCellOptionsOnEnter";

  private pending_: Promise<void> = Promise.resolve();

  constructor(private readonly engine_: MarkdownEngine) { }

  public execute(): Promise<void> {
    const enter = () => this.enter();
    this.pending_ = this.pending_.then(enter, enter);
    return this.pending_;
  }

  // the actual "on Enter" handler, which is very rarely run due to being
  // guarded on `kCursorOnAnyCellOptionLineContextKey`. we must fall back
  // to typing a bare `\n` if we don't apply our own custom edit (VS Code
  // handles `\n` vs `\r\n` for us).
  private async enter(): Promise<void> {
    const editor = window.activeTextEditor;
    if (!editor) {
      return typeNewline();
    }

    const edit = continueCellOptionsOnEnterEdit(editor, this.engine_);
    if (!edit) {
      return typeNewline();
    }

    // try applying our custom edit
    const applied = await editor.edit((builder) => builder.replace(edit.range, edit.text));

    if (!applied) {
      return typeNewline();
    }

    // scroll into view, not likely to be needed, but could be useful if the
    // user is at the very bottom of their screen and we insert an option
    // comment line
    editor.selection = new Selection(edit.cursor, edit.cursor);
    editor.revealRange(new Range(edit.cursor, edit.cursor));
  }
}

interface ContinueCellOptionsOnEnterEdit {
  range: Range;
  text: string;
  cursor: Position;
}

function continueCellOptionsOnEnterEdit(
  editor: TextEditor,
  engine: MarkdownEngine
): ContinueCellOptionsOnEnterEdit | undefined {
  const document = editor.document;
  const cursor = editor.selection.active;

  const line = document.lineAt(cursor.line);
  const text = line.text.slice(line.firstNonWhitespaceCharacterIndex);

  if (!kAnyCellOptionRegExp.test(text)) {
    // quick confirmation that `kCursorOnAnyCellOptionLineContextKey` didn't lie
    // to us, mainly to just be defensive!
    return undefined;
  }

  // only now do we do the more expensive parse
  const tokens = engine.parse(document);

  const block = languageBlockAtLine(tokens, cursor.line);
  if (!block) {
    return undefined;
  }

  const language = languageNameFromBlock(block);
  const indent = line.text.slice(0, line.firstNonWhitespaceCharacterIndex);
  const optionComment = langOptionCommentPattern(language).exec(text)?.[0];
  if (!optionComment) {
    // the cell option didn't match this cell's language (i.e. we are in an R
    // cell and by some chance the user typed `//|`, which matched
    // `kCursorOnAnyCellOptionLineContextKey`'s quick check but isn't actually
    // relevant for this cell's language)
    return undefined;
  }

  const optionCommentEnd = indent.length + optionComment.length;
  if (cursor.character < optionCommentEnd) {
    return undefined;
  }

  const optionCloseComment = langCommentChars(language)[1];
  if (optionCloseComment !== undefined) {
    // block comments require a bit more work than standard line comments
    return continueBlockCommentCellOptionsOnEnterEdit(
      line.text,
      cursor,
      indent,
      optionComment,
      optionCommentEnd,
      optionCloseComment
    );
  }

  if (line.text.slice(optionCommentEnd).trim() === "") {
    // there is no text on the option comment line, i.e. user did `#| <Enter>`,
    // we clear this line and put the cursor back at the start of the indent
    return {
      range: line.range,
      text: indent,
      cursor: new Position(cursor.line, indent.length),
    };
  } else {
    // there is text on the option comment line, i.e. user did `#| echo: false<Enter>`,
    // we "continue" the option comment block by inserting another `#| `
    return {
      range: new Range(cursor, cursor),
      text: "\n" + indent + optionComment,
      cursor: new Position(cursor.line + 1, optionCommentEnd),
    };
  }
}

// like the `#|` case, for languages whose option lines are block comments,
// e.g. sas's `*| echo: false;` and c's `/*| echo: false */`. every option line
// carries its own closing characters, so a continued line gets them too
function continueBlockCommentCellOptionsOnEnterEdit(
  text: string,
  cursor: Position,
  indent: string,
  optionOpenComment: string,
  optionOpenCommentEnd: number,
  optionCloseComment: string
): ContinueCellOptionsOnEnterEdit | undefined {
  // the closing characters, with the spacing before them, at the end of the
  // line (e.g. `;` or ` */`)
  const closing = new RegExp("(\\s*" + escapeRegExp(optionCloseComment) + ")\\s*$").exec(
    text.slice(optionOpenCommentEnd)
  );
  if (!closing) {
    // not a complete option line (yet), so leave it alone
    return undefined;
  }
  const close = closing[1];
  const bodyEnd = optionOpenCommentEnd + closing.index;

  if (text.slice(optionOpenCommentEnd, bodyEnd).trim() === "") {
    // there is no option on the line, i.e. user did `*| ;<Enter>`, we clear
    // this line and put the cursor back at the start of the indent
    return {
      range: new Range(cursor.line, 0, cursor.line, text.length),
      text: indent,
      cursor: new Position(cursor.line, indent.length),
    };
  }

  const lineEnd = new Position(cursor.line, text.length);
  if (cursor.character >= bodyEnd) {
    // the cursor is on or after the closing characters, i.e. user did
    // `*| echo: false;<Enter>`, we add a new `*| ;` line with the cursor
    // before its closing characters
    return {
      range: new Range(lineEnd, lineEnd),
      text: "\n" + indent + optionOpenComment + close,
      cursor: new Position(cursor.line + 1, optionOpenCommentEnd),
    };
  }

  // the cursor is in the option, i.e. user did `*| echo: <Enter>false;`, we
  // close this line and carry the rest of the option over to a new line
  const before = text.slice(0, cursor.character).trimEnd();
  const after = text.slice(cursor.character).trimStart();
  return {
    range: new Range(cursor.line, 0, cursor.line, text.length),
    text: before + close + "\n" + indent + optionOpenComment + after,
    cursor: new Position(cursor.line + 1, optionOpenCommentEnd),
  };
}

function typeNewline(): Thenable<void> {
  return commands.executeCommand<void>("type", { text: "\n" });
}
