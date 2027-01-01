/*
 * math-service.test.ts
 *
 * Copyright (C) 2027 by Posit Software, PBC
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { editorMathJsonRpcServer } from 'editor-core';

import { mathServerMethods } from '../src/services/math';

test('the visual editor client sends the document path, so its macros apply', async () => {
  const methods = mathServerMethods({
    getDocument: (filePath: string) => ({
      filePath,
      code: '\\newcommand{\\B}{\\mathcal{B}}',
      lastModified: new Date(),
    }),
  });
  const math = editorMathJsonRpcServer((method, params) => methods[method](params ?? []));

  const result = await math.mathjaxTypeset(
    'p(\\B)',
    { format: 'svg', theme: 'light', scale: 1, extensions: [] },
    '/doc.qmd'
  );

  assert.equal(result.error, undefined);
  assert.match(result.math ?? '', /^<svg /);
  // MathJax reports no error for an undefined macro, it renders it in red
  assert.doesNotMatch(result.math ?? '', /fill="red"/);
});
