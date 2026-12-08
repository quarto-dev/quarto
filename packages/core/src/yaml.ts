/*
 * yaml.ts
 *
 * Copyright (C) 2022-2026 by Posit Software, PBC
 */

import * as jsYaml from "js-yaml";

import { Metadata } from "./metadata";

export function removeYamlDelimiters(yaml: string) {
  return yaml
    .replace(/^---/, "")
    .replace(/---\s*$/, "");
}

/**
 * The value of a scalar tagged `!expr`: an R expression that knitr evaluates
 * at render.
 *
 * For example, `day: !expr Sys.Date()` loads as:
 *
 * ```
 * { day: { value: "Sys.Date()", tag: "!expr" } }
 * ```
 */
export interface YamlExpr {
  value: string;
  tag: "!expr";
}

/**
 * Quarto's `!expr` tag, which js-yaml does not know (and so throws on). It
 * loads as Quarto CLI loads it (see `YamlExpr`). Add it to a schema with
 * `schema.withTags(exprTag)`.
 */
export const exprTag = jsYaml.defineScalarTag<YamlExpr>("!expr", {
  resolve: (source) => ({ value: source, tag: "!expr" }),
  // load only: nothing is dumped with this tag
  identify: () => false,
});

// js-yaml's default schema with Quarto's `!expr` tag
const kQuartoSchema = jsYaml.CORE_SCHEMA.withTags(exprTag);

/**
 * Parse a single YAML document.
 *
 * Like js-yaml's `load()`, except that empty input (empty, whitespace-only or
 * comment-only) returns `undefined` rather than throwing, as js-yaml 4 did,
 * and that Quarto's `!expr` tag is known (see `exprTag`), unless `options`
 * names another schema. Invalid YAML and multi-document input still throw.
 */
export function loadYaml(src: string, options?: jsYaml.LoadOptions): unknown {
  const docs = jsYaml.loadAll(src, { schema: kQuartoSchema, ...options });
  if (docs.length > 1) {
    throw new jsYaml.YAMLException(
      "expected a single document in the stream, but found more",
    );
  }
  return docs[0];
}

export function asYamlText(yaml: Metadata) {
  return jsYaml.dump(yaml, {
    indent: 2,
    lineWidth: -1,
    skipInvalid: true,
  });
}

