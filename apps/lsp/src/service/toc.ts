/*
 * toc.ts
 *
 * Copyright (C) 2023-2026 by Posit Software, PBC
 * Copyright (c) Microsoft Corporation. All rights reserved.
 */

import { CancellationToken } from 'vscode-languageserver';
import * as lsp from 'vscode-languageserver-types';
import { URI } from 'vscode-uri';

import { Disposable } from 'core';
import {
  Token,
  isCallout,
  isProof,
  isTheorem,
  makeRange,
  parseFrontMatterStr,
  isExecutableLanguageBlock,
  isWithinRange,
  isTabset,
  isFrontMatter,
  isHeader,
  isCodeBlock,
  kAttrIdentifier,
  getDocUri,
  getLine,
  Document,
  Parser,
  documentFrontMatter,
  usesKnitr,

} from 'quarto-core';

import { ILogger } from './logging';
import { pandocSlugifier, ISlugifier, Slug } from './slugify';

import { IWorkspace } from './workspace';
import { MdDocumentInfoCache } from './workspace-cache';

const kUnlabelledCodeCell = '(code cell)';

export enum TocEntryType { Title, Header, CodeCell, Div };

export interface TocEntry {
  readonly type: TocEntryType;
  readonly slug: Slug;
  readonly text: string;
  readonly level: number;
  readonly line: number;

  /**
   * The entire range of the entry.
   *
  * For the doc:
   *
   * ```md
   * # Head #
   * text
   * # Next head #
   * ```
   *
   * This is the range from `# Head #` to `# Next head #`
   */
  readonly sectionLocation: lsp.Location;
}

export interface TocHeaderEntry extends TocEntry {
  /**
   * The range of the header declaration.
   *
   * For the doc:
   *
   * ```md
   * # Head #
   * text
   * ```
   *
   * This is the range of `# Head #`
   */
  readonly headerLocation: lsp.Location;

  /**
   * The range of the header text.
   *
   * For the doc:
   *
   * ```md
   * # Head #
   * text
   * ```
   *
   * This is the range of `Head`
   */
  readonly headerTextLocation: lsp.Location;
}

export function isTocHeaderEntry(entry?: TocEntry): entry is TocHeaderEntry {
  return entry !== undefined &&
    'headerLocation' in entry &&
    'headerTextLocation' in entry;
}

/**
 * The label in the header line of an R Markdown style code chunk, such as
 * `{r label, echo=FALSE}` or `{r, label="label"}`.
 *
 * As in knitr, the label is the first chunk option if it has no name, and
 * otherwise the `label` option. The options are R code, which this matches with
 * patterns rather than parses, so it only finds a `label` option in quotes, and
 * can take one from inside the value of another option.
 */
function chunkHeaderLabel(line: string): string | undefined {
  // options follow the engine after a space or comma. (the patterns here
  // avoid overlapping repetitions, which would backtrack quadratically on
  // long malformed lines)
  const header = line.match(/^[\t >]*`{3,}\s*\{[a-zA-Z0-9_-]+(?:[\s,](.*))?\}\s*$/);
  if (!header?.[1]) {
    return undefined;
  }
  const options = header[1].replace(/^[\s,]+/, "");

  // first option without a name, quoted or not
  const first = options.match(/^(?:(["'])(.*?)\1\s*|([^,="']+))(?:,|$)/);
  const label = (first?.[2] ?? first?.[3])?.trim();
  if (label) {
    return label;
  }

  // the label option
  const option = options.match(/(?:^|[\s,])label\s*=\s*(["'])(.*?)\1/);
  return option?.[2].trim() || undefined;
}

export class TableOfContents {

  public static async create(parser: Parser, document: Document, token: CancellationToken): Promise<TableOfContents> {
    const { entries, anchors } = await this.#buildPandocToc(parser, document, token);
    return new TableOfContents(entries, pandocSlugifier, anchors);
  }

  public static async createForContainingDoc(parser: Parser, workspace: IWorkspace, document: Document, token: CancellationToken): Promise<TableOfContents> {
    const context = workspace.getContainingDocument?.(getDocUri(document));
    if (context) {
      const tocs = await Promise.all(Array.from(context.children, async cell => {
        const doc = await workspace.openMarkdownDocument(cell.uri);
        if (!doc || token.isCancellationRequested) {
          return { entries: [], anchors: [] };
        }
        return this.#buildPandocToc(parser, doc, token);
      }));
      return new TableOfContents(
        tocs.flatMap(toc => toc.entries),
        pandocSlugifier,
        tocs.flatMap(toc => toc.anchors)
      );
    }

    return this.create(parser, document, token);
  }

  static async #buildPandocToc(parser: Parser, document: Document, token: CancellationToken): Promise<{ entries: TocEntry[], anchors: TocEntry[] }> {

    const docUri = getDocUri(document);

    const toc: TocEntry[] = [];
    // Other link targets that aren't part of the outline, such as `::: {#id}` divs
    const anchors: TocEntry[] = [];
    const tokens = parser(document);
    if (token.isCancellationRequested) {
      return { entries: [], anchors: [] };
    }

    // compute restricted ranges (ignore headings in these ranges)
    const isWithinIgnoredRange = isWithinRange(tokens, token => isCallout(token) || isTheorem(token) || isProof(token));
    const isWithinTabset = isWithinRange(tokens, isTabset);

    const existingSlugEntries = new Map<string, { count: number }>();

    const toSlug = (text: string) => {
      let slug = pandocSlugifier.fromHeading(text);
      const existingSlugEntry = existingSlugEntries.get(slug.value);
      if (existingSlugEntry) {
        ++existingSlugEntry.count;
        slug = pandocSlugifier.fromHeading(slug.value + '-' + existingSlugEntry.count);
      } else {
        existingSlugEntries.set(slug.value, { count: 0 });
      }
      return slug;
    }

    // An explicit `{#id}` replaces the auto-generated identifier, as in
    // Pandoc. It's still recorded so that later auto-generated identifiers
    // don't reuse it.
    const explicitSlug = (token: Token) => {
      const id = token.attr?.[kAttrIdentifier];
      if (!id) {
        return undefined;
      }
      const slug = pandocSlugifier.fromHeading(id);
      if (!existingSlugEntries.has(slug.value)) {
        existingSlugEntries.set(slug.value, { count: 0 });
      }
      return slug;
    }

    const asLocation = (range: lsp.Range): lsp.Location => {
      return {
        uri: docUri.toString(),
        range
      }
    }

    const maxHeadingLevel = tokens.reduce((max: number, token: Token) => {
      return (isHeader(token) && token.data.level < max) ? token.data.level : max;
    }, 2);

    // labels in chunk headers only have a meaning when knitr renders the
    // document. (quarto renders .Rmd files with knitr whatever is in them)
    const isKnitr = /\.(?:rmd|rmarkdown)$/i.test(docUri.path) ||
      usesKnitr(documentFrontMatter(parser, document), () => tokens);

    let lastLevel = 2;

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (isFrontMatter(token)) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const meta = parseFrontMatterStr(token.data) as any;
        if (typeof (meta) === "object" && typeof (meta.title) === "string") {
          toc.push({
            type: TocEntryType.Title,
            slug: toSlug(meta.title),
            text: meta.title,
            level: maxHeadingLevel,
            line: token.range.start.line,
            sectionLocation: asLocation(token.range),
          })
        }
      } else if (isHeader(token) && !isWithinIgnoredRange(token)) {

        // type
        const type = TocEntryType.Header;

        // text
        const text = token.data.text;

        // slug
        const slug = explicitSlug(token) ?? toSlug(text);

        // line
        const line = token.range.start.line;

        // level
        const level = isWithinTabset(token) ? lastLevel + 1 : token.data.level;
        lastLevel = token.data.level + 1;

        // sectionLocation
        const sectionStart = token.range.start;
        const containingDivElement = tokens.slice(0, i).reverse().find(el => el.type === "Div" && el.range.end.line > sectionStart.line);
        const nextPeerElement = tokens.slice(i + 1).find(el => !isWithinTabset(el) && isHeader(el) && (el.data.level <= level));
        const sectionEndLine = (nextPeerElement && containingDivElement)
          ? Math.min(nextPeerElement.range.start.line - 1, containingDivElement.range.end.line - 2)
          : nextPeerElement
            ? nextPeerElement.range.start.line - 1
            : containingDivElement
              ? containingDivElement.range.end.line - 2
              : (document.lineCount - 1);
        const sectionEndCharacter = getLine(document, sectionEndLine).length;
        const sectionLocation = makeRange(sectionStart, lsp.Position.create(sectionEndLine, sectionEndCharacter));

        // headerLocation
        const headerLocation = token.range;

        // headerTextLocation
        let headerTextLocation = token.range;
        const headerLine = getLine(document, line);
        const headerTextMatch = headerLine.match(/(^#*\s+)([^{]+)/);
        if (headerTextMatch) {
          headerTextLocation = makeRange(
            lsp.Position.create(token.range.start.line, headerTextMatch[1].length),
            lsp.Position.create(token.range.start.line, headerTextMatch[0].length))
        }

        const tocEntry: TocHeaderEntry = {
          type,
          slug,
          text,
          level,
          line,
          sectionLocation: asLocation(sectionLocation),
          headerLocation: asLocation(headerLocation),
          headerTextLocation: asLocation(headerTextLocation)
        }

        toc.push(tocEntry);

      } else if (isCodeBlock(token) && isExecutableLanguageBlock(token)) {
        const match = (token.data).match(/(?:#|\/\/|)\| label:\s+(.+)/);
        const label = match ? match[1] : undefined;
        const headerLabel = isKnitr
          ? chunkHeaderLabel(getLine(document, token.range.start.line))
          : undefined;
        toc.push({
          type: TocEntryType.CodeCell,
          // a header label names the cell but is not a link target, as knitr
          // writes no anchor for a plain chunk label (only for `fig-` and
          // `tbl-` labels)
          slug: toSlug(label ?? kUnlabelledCodeCell),
          text: label ?? headerLabel ?? kUnlabelledCodeCell,
          level: lastLevel,
          line: token.range.start.line,
          sectionLocation: asLocation(token.range),
        })
      } else if (token.type === "Div") {
        const slug = explicitSlug(token);
        if (slug) {
          anchors.push({
            type: TocEntryType.Div,
            slug,
            text: token.attr![kAttrIdentifier],
            level: lastLevel,
            line: token.range.start.line,
            sectionLocation: asLocation(token.range),
          });
        }
      }
    }

    return { entries: toc, anchors };
  }


  public static readonly empty = new TableOfContents([], pandocSlugifier);

  readonly #slugifier: ISlugifier;

  private constructor(
    public readonly entries: readonly TocEntry[],
    slugifier: ISlugifier,
    // Link targets that aren't in the outline (`entries`), such as divs with
    // an `{#id}`.
    private readonly anchors: readonly TocEntry[] = [],
  ) {
    this.#slugifier = slugifier;
  }

  public lookup(fragment: string): TocEntry | undefined {
    const slug = this.#slugifier.fromHeading(fragment);
    return this.entries.find(entry => entry.slug.equals(slug))
      ?? this.anchors.find(entry => entry.slug.equals(slug));
  }
}


export class MdTableOfContentsProvider extends Disposable {

  readonly #cache: MdDocumentInfoCache<TableOfContents>;

  readonly #parser: Parser;
  readonly #workspace: IWorkspace;
  readonly #logger: ILogger;

  constructor(
    parser: Parser,
    workspace: IWorkspace,
    logger: ILogger,
  ) {
    super();

    this.#parser = parser;
    this.#workspace = workspace;
    this.#logger = logger;

    this.#cache = this._register(new MdDocumentInfoCache<TableOfContents>(workspace, (doc, token) => {
      this.#logger.logDebug('TableOfContentsProvider.create', { document: doc.uri, version: doc.version });
      return TableOfContents.create(parser, doc, token);
    }));
  }

  public async get(resource: URI): Promise<TableOfContents> {
    return await this.#cache.get(resource) ?? TableOfContents.empty;
  }

  public getForDocument(doc: Document): Promise<TableOfContents> {
    return this.#cache.getForDocument(doc);
  }

  public getForContainingDoc(doc: Document, token: CancellationToken): Promise<TableOfContents> {
    return TableOfContents.createForContainingDoc(this.#parser, this.#workspace, doc, token);
  }
}
