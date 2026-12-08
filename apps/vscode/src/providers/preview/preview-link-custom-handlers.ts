/*
 * preview-link-custom-handlers.ts
 *
 * Copyright (C) 2026 by Posit Software, PBC
 */

import { Disposable, Uri } from "vscode";

/**
 * Handles a link that the user clicked in the Quarto preview.
 *
 * The link comes from document content, so treat it as untrusted input.
 */
export type PreviewLinkCustomHandler = (uri: Uri) => unknown;

// Web and file links keep their default behavior, and VS Code routes editor
// schemes to the URI handlers that extensions register with VS Code
const kReservedSchemes = new Set([
  "http",
  "https",
  "file",
  "vscode",
  "vscode-insiders",
  "positron",
]);

// URI scheme syntax from RFC 3986, section 3.1: a letter, then any letters,
// digits, "+", "-", or ".". Only lowercase, because `register()` lowercases
// the scheme before it checks it.
// https://www.rfc-editor.org/rfc/rfc3986#section-3.1
const kUriSchemePattern = /^[a-z][a-z0-9+.-]*$/;

/**
 * Maps URI schemes to handlers that other extensions register through the
 * public API. The preview asks the registry first when the user clicks a
 * link that leaves the preview, and opens the link externally only when no
 * handler owns its scheme.
 */
export class PreviewLinkCustomHandlerRegistry {
  private readonly handlers_ = new Map<string, PreviewLinkCustomHandler>();

  register(scheme: string, handler: PreviewLinkCustomHandler): Disposable {
    const key = scheme.toLowerCase();
    if (!kUriSchemePattern.test(key)) {
      throw new Error(`Invalid URI scheme: '${scheme}'`);
    }
    if (kReservedSchemes.has(key)) {
      throw new Error(`Preview links with the '${key}' scheme are reserved`);
    }
    if (this.handlers_.has(key)) {
      throw new Error(`A preview link custom handler for '${key}' is already registered`);
    }
    this.handlers_.set(key, handler);
    return new Disposable(() => {
      if (this.handlers_.get(key) === handler) {
        this.handlers_.delete(key);
      }
    });
  }

  /**
   * Calls the registered handler for the link's scheme, if there is one.
   * Handlers can have side effects, such as running a command.
   *
   * Returns true when a handler owns the scheme, and false when no handler
   * owns it, so the caller can open the link externally. A handler that
   * throws still owns the link. The error is logged and the preview does
   * not open the link externally as a fallback.
   */
  async handle(uri: Uri): Promise<boolean> {
    const handler = this.handlers_.get(uri.scheme.toLowerCase());
    if (!handler) {
      return false;
    }
    try {
      await handler(uri);
    } catch (error) {
      console.error(`Quarto preview link custom handler for '${uri.scheme}' failed`, error);
    }
    return true;
  }
}

export const previewLinkCustomHandlers = new PreviewLinkCustomHandlerRegistry();
