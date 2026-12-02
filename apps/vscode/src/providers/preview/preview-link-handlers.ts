/*
 * preview-link-handlers.ts
 *
 * Copyright (C) 2026 by Posit Software, PBC
 */

import { Disposable, Uri } from "vscode";

/**
 * Handles a link that the user clicked in the Quarto preview.
 *
 * The link comes from document content, so treat it as untrusted input.
 */
export type PreviewLinkHandler = (uri: Uri) => unknown;

// The preview keeps its own behavior for these schemes.
const kReservedSchemes = new Set(["http", "https"]);

/**
 * Maps URI schemes to handlers that other extensions register through the
 * public API. The preview asks the registry first when the user clicks a
 * link that leaves the preview, and opens the link externally only when no
 * handler owns its scheme.
 */
export class PreviewLinkHandlerRegistry {
  private readonly handlers_ = new Map<string, PreviewLinkHandler>();

  register(scheme: string, handler: PreviewLinkHandler): Disposable {
    const key = scheme.toLowerCase();
    if (!/^[a-z][a-z0-9+.-]*$/.test(key)) {
      throw new Error(`Invalid URI scheme: '${scheme}'`);
    }
    if (kReservedSchemes.has(key)) {
      throw new Error(`The Quarto preview handles '${key}' links itself`);
    }
    if (this.handlers_.has(key)) {
      throw new Error(`A preview link handler for '${key}' is already registered`);
    }
    this.handlers_.set(key, handler);
    return new Disposable(() => {
      if (this.handlers_.get(key) === handler) {
        this.handlers_.delete(key);
      }
    });
  }

  /**
   * Returns true if a registered handler owns the link's scheme. A handler
   * that throws still owns the link, so the preview does not open it
   * externally as a fallback.
   */
  async handle(uri: Uri): Promise<boolean> {
    const handler = this.handlers_.get(uri.scheme.toLowerCase());
    if (!handler) {
      return false;
    }
    try {
      await handler(uri);
    } catch (error) {
      console.error(`Quarto preview link handler for '${uri.scheme}' failed`, error);
    }
    return true;
  }
}

export const previewLinkHandlers = new PreviewLinkHandlerRegistry();
