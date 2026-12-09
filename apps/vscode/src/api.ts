/*
 * api.ts
 *
 * Copyright (C) 2026 by Posit Software, PBC
 */

import { Disposable, Uri } from "vscode";
import { QuartoContext } from "quarto-core";
import { previewLinkCustomHandlers } from "./providers/preview/preview-link-custom-handlers";

/**
 * Public API for the Quarto extension.
 *
 * Other extensions can access this API to get information about the Quarto CLI
 * that the Quarto extension is using. This is useful when you need to know
 * the exact Quarto binary path, including when Quarto is bundled in Positron
 * or installed in a Python virtual environment.
 *
 * ## Usage from another extension
 *
 * Since your extension cannot import types from the Quarto extension directly,
 * copy this interface definition into your own codebase:
 *
 * ```typescript
 * // Copy this interface into your extension
 * interface QuartoExtensionApi {
 *   getQuartoPath(): string | undefined;
 *   getQuartoVersion(): string | undefined;
 *   isQuartoAvailable(): boolean;
 *   registerPreviewLinkCustomHandler(
 *     scheme: string,
 *     handler: (uri: vscode.Uri) => unknown
 *   ): vscode.Disposable;
 * }
 *
 * // Then use it like this:
 * async function getQuartoPathFromExtension(): Promise<string | undefined> {
 *   const quartoExt = vscode.extensions.getExtension('quarto.quarto');
 *   if (!quartoExt) {
 *     return undefined;
 *   }
 *   if (!quartoExt.isActive) {
 *     await quartoExt.activate();
 *   }
 *   const api = quartoExt.exports as QuartoExtensionApi;
 *   return api.getQuartoPath();
 * }
 * ```
 */
export interface QuartoExtensionApi {
  /**
   * Get the path to the Quarto CLI binary that the extension is using.
   * Returns undefined if Quarto is not available.
   */
  getQuartoPath(): string | undefined;

  /**
   * Get the version of Quarto that the extension is using.
   * Returns undefined if Quarto is not available.
   */
  getQuartoVersion(): string | undefined;

  /**
   * Check if Quarto is available.
   */
  isQuartoAvailable(): boolean;

  /**
   * Handle links with a custom URI scheme in the Quarto preview.
   *
   * When the integrated preview opens a link with this scheme, Quarto calls
   * the handler instead of opening the link externally. Usually this happens
   * when the user clicks the link. Only one handler can own a scheme. The
   * `http`, `https`, `file`, `vscode`, `vscode-insiders`, and `positron`
   * schemes are reserved.
   *
   * The link comes from document content. Quarto ignores requests from frames
   * that the document embeds, but script in the document itself can open a
   * link without a user click. The handler must treat the link as untrusted
   * input and decide what is safe to do, for example check workspace trust or
   * an allowlist before it runs a command.
   *
   * For example, an extension can support `command:` links:
   *
   * ```typescript
   * context.subscriptions.push(
   *   api.registerPreviewLinkCustomHandler("command", async (uri) => {
   *     if (!vscode.workspace.isTrusted || !allowed.includes(uri.path)) {
   *       return;
   *     }
   *     const args = uri.query ? JSON.parse(uri.query) : [];
   *     await vscode.commands.executeCommand(uri.path, ...args);
   *   })
   * );
   * ```
   *
   * @returns A disposable that removes the handler.
   * @throws If the scheme is invalid, reserved, or already has a handler.
   */
  registerPreviewLinkCustomHandler(
    scheme: string,
    handler: (uri: Uri) => unknown
  ): Disposable;
}

/**
 * Create the public API for the Quarto extension.
 */
export function createQuartoExtensionApi(quartoContext: QuartoContext): QuartoExtensionApi {
  return {
    getQuartoPath(): string | undefined {
      if (!quartoContext.available) {
        return undefined;
      }
      return quartoContext.binPath;
    },

    getQuartoVersion(): string | undefined {
      if (!quartoContext.available) {
        return undefined;
      }
      return quartoContext.version;
    },

    isQuartoAvailable(): boolean {
      return quartoContext.available;
    },

    registerPreviewLinkCustomHandler(scheme, handler): Disposable {
      return previewLinkCustomHandlers.register(scheme, handler);
    },
  };
}
