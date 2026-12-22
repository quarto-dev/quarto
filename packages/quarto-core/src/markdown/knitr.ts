/*
 * knitr.ts
 *
 * Copyright (C) 2026 by Posit Software, PBC
 */

import { isExecutableLanguageBlockOf } from "./language";
import { Token } from "./token";

/**
 * Whether knitr renders a document: the front matter can choose the engine,
 * and otherwise it's knitr if there are R cells.
 *
 * @param frontMatter The document's front matter. Callers may get it in their
 * own way (e.g. from the comments of a script).
 * @param parse Gets the document's tokens. Only called if the front matter
 * doesn't choose the engine.
 */
export function usesKnitr(frontMatter: Record<string, unknown>, parse: () => Token[]): boolean {
  // engine option
  const engineOption = frontMatter["engine"];
  if (engineOption === "knitr") {
    return true;
  } else if (engineOption !== undefined) {
    return false;
  }

  // knitr options
  if (frontMatter["knitr"] !== undefined) {
    return true;
  }

  // jupyter options
  if (frontMatter["jupyter"] !== undefined) {
    return false;
  }

  // if there are R language blocks then this is knitr
  return parse().some(isExecutableLanguageBlockOf("r"));
}
