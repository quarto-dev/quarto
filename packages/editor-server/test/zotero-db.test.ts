/*
 * zotero-db.test.ts
 *
 * Copyright (C) 2026 by Posit Software, PBC
 */

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { withZoteroDb } from '../src/core/zotero/local/db';

let tmp: string;
let dataDir: string;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zotero-db-test-'));
  // quartoCacheDir() is derived from these, so the copy lands under tmp
  process.env.HOME = tmp;
  process.env.XDG_CACHE_HOME = path.join(tmp, 'cache');
  process.env.LOCALAPPDATA = path.join(tmp, 'cache');

  // a WAL-mode database, like Zotero's
  dataDir = path.join(tmp, 'Zotero');
  fs.mkdirSync(dataDir);
  const db = new DatabaseSync(path.join(dataDir, 'zotero.sqlite'));
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("CREATE TABLE libraries (libraryID INTEGER PRIMARY KEY, type TEXT)");
  db.exec("INSERT INTO libraries VALUES (1, 'user'), (2, 'group')");
  db.close();
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const libraryTypes = () => withZoteroDb(dataDir, async db =>
  db.all("SELECT type FROM libraries WHERE libraryID > :min ORDER BY libraryID", { ':min': 0 })
    .map(row => row.type)
);

const lockDirs = () => fs.readdirSync(tmp, { recursive: true, encoding: 'utf8' })
  .filter(f => f.endsWith('.lock'));

test('queries a copy of a WAL-mode database', async () => {
  assert.deepEqual(await libraryTypes(), ['user', 'group']);
  assert.deepEqual(lockDirs(), []);
});

test('a lock left by a killed process does not block later queries', async () => {
  await libraryTypes();
  const copies = fs.readdirSync(tmp, { recursive: true, encoding: 'utf8' })
    .filter(f => f.endsWith('.sqlite') && !f.startsWith('Zotero'));
  assert.equal(copies.length, 1);
  fs.mkdirSync(path.join(tmp, `${copies[0]}.lock`));

  assert.deepEqual(await libraryTypes(), ['user', 'group']);
  assert.deepEqual(lockDirs(), []);
});

test('concurrent callers are serialized', async () => {
  const results = await Promise.all([libraryTypes(), libraryTypes(), libraryTypes()]);
  assert.deepEqual(results, [['user', 'group'], ['user', 'group'], ['user', 'group']]);
});

test('keeps the database open while an async callback awaits', async () => {
  const types = await withZoteroDb(dataDir, async db => {
    await Promise.resolve();
    return db.all("SELECT type FROM libraries ORDER BY libraryID").map(row => row.type);
  });
  assert.deepEqual(types, ['user', 'group']);
  assert.deepEqual(lockDirs(), []);
});

test('closes the database and releases the lock after an async callback rejects', async () => {
  await assert.rejects(
    withZoteroDb(dataDir, async db => {
      await Promise.resolve();
      db.all("SELECT type FROM libraries");
      throw new Error('callback failed');
    }),
    /callback failed/
  );
  assert.deepEqual(lockDirs(), []);
  assert.deepEqual(await libraryTypes(), ['user', 'group']);
});

test('serializes concurrent callers when the first callback awaits before querying', async () => {
  const order: string[] = [];
  const first = withZoteroDb(dataDir, async db => {
    order.push('first:start');
    await new Promise(resolve => setTimeout(resolve, 20));
    const rows = db.all("SELECT type FROM libraries ORDER BY libraryID").map(row => row.type);
    order.push('first:end');
    return rows;
  });
  const second = withZoteroDb(dataDir, async db => {
    order.push('second:start');
    const rows = db.all("SELECT type FROM libraries ORDER BY libraryID").map(row => row.type);
    order.push('second:end');
    return rows;
  });
  assert.deepEqual(await Promise.all([first, second]), [['user', 'group'], ['user', 'group']]);
  assert.deepEqual(order, ['first:start', 'first:end', 'second:start', 'second:end']);
  assert.deepEqual(lockDirs(), []);
});

