/*
 * biblio.test.ts
 *
 * Copyright (C) 2026 by Posit Software, PBC
 */

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { QuartoContext, quartoContextUnavailable } from 'quarto-core';

import { cslRefs, generateHTMLBibliography } from '../src/core/biblio';

// Pandoc would read ~in~ as a subscript and ' as a curly quote
const kDirName = "it's~in~here";

let tmp: string;
let dir: string;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-test-'));
  dir = path.join(tmp, kDirName);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'refs.bib'), '@book{key1, title = {A Title}}\n');
  fs.writeFileSync(path.join(dir, 'style.csl'), '<style/>\n');
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

// a context that records calls to Pandoc, which isn't installed for these tests
function recordingContext(output: (args: string[]) => string) {
  const calls: Array<{ input: string, args: string[] }> = [];
  const context: QuartoContext = {
    ...quartoContextUnavailable(),
    runPandoc: (options, ...args) => {
      calls.push({ input: String(options.input ?? ''), args });
      return output(args);
    }
  };
  return { context, calls };
}

const optionValue = (args: string[], name: string) =>
  args.find(arg => arg.startsWith(`${name}=`))?.slice(name.length + 1);

test('reads citations from a path with markdown characters', () => {
  const { context, calls } = recordingContext(args =>
    args.includes('--citeproc') ? '<div id="ref-key1">\nA Title.\n</div>' : '[]'
  );

  const refs = cslRefs(context, path.join(dir, 'doc.qmd'), {
    bibliography: 'refs.bib',
    csl: 'style.csl'
  });
  assert.deepEqual(refs, [{ id: 'key1', cite: 'A Title.' }]);

  const citeproc = calls.find(call => call.args.includes('--citeproc'));
  assert.ok(citeproc);
  assert.equal(optionValue(citeproc.args, '--bibliography'), path.join(dir, 'refs.bib'));
  assert.equal(optionValue(citeproc.args, '--csl'), path.join(dir, 'style.csl'));
  assert.ok(!citeproc.input.includes(kDirName));
});

test('renders a bibliography with a CSL path with markdown characters', () => {
  const { context, calls } = recordingContext(() => '<div></div>');
  const csl = path.join(dir, 'style.csl');

  generateHTMLBibliography(context, '[]', csl);
  generateHTMLBibliography(context, '[]');

  assert.ok(optionValue(calls[0].args, '--bibliography')?.endsWith('.json'));
  assert.equal(optionValue(calls[0].args, '--csl'), csl);
  assert.ok(!calls[0].input.includes(kDirName));
  assert.equal(optionValue(calls[1].args, '--csl'), undefined);
});

test('preserves backslashes and leading dashes in citeproc arguments', () => {
  const { context, calls } = recordingContext(() => '<div></div>');

  generateHTMLBibliography(context, '[]', 'has\\backslash\\style.csl');
  generateHTMLBibliography(context, '[]', '-style.csl');

  assert.equal(optionValue(calls[0].args, '--csl'), 'has\\backslash\\style.csl');
  assert.equal(optionValue(calls[1].args, '--csl'), '-style.csl');
});
