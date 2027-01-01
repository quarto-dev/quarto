/*
 * zotero-source.test.ts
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
import { getCollection } from '../src/core/zotero/local/source';

let tmp: string;
let dataDir: string;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zotero-source-test-'));
  // quartoCacheDir() is derived from these, so the copy lands under tmp
  process.env.HOME = tmp;
  process.env.XDG_CACHE_HOME = path.join(tmp, 'cache');
  process.env.LOCALAPPDATA = path.join(tmp, 'cache');

  // the parts of Zotero's schema that getCollection() reads
  dataDir = path.join(tmp, 'Zotero');
  fs.mkdirSync(dataDir);
  const db = new DatabaseSync(path.join(dataDir, 'zotero.sqlite'));
  db.exec(`
    PRAGMA journal_mode=WAL;

    CREATE TABLE libraries (libraryID INTEGER PRIMARY KEY, type TEXT);
    INSERT INTO libraries VALUES (1, 'user'), (2, 'group');

    CREATE TABLE collections (
      collectionID INTEGER PRIMARY KEY, parentCollectionID INT, clientDateModified TIMESTAMP, libraryID INT, key TEXT
    );
    INSERT INTO collections VALUES
      (10, NULL, '2026-01-01 00:00:00', 1, 'PARENT'),
      (11, 10, '2026-01-01 00:00:00', 1, 'CHILD');

    CREATE TABLE itemTypes (itemTypeID INTEGER PRIMARY KEY, typeName TEXT);
    INSERT INTO itemTypes VALUES (1, 'journalArticle'), (2, 'book');

    CREATE TABLE items (
      itemID INTEGER PRIMARY KEY, itemTypeID INT, clientDateModified TIMESTAMP, libraryID INT, key TEXT
    );
    INSERT INTO items VALUES
      (100, 2, '2026-01-02 00:00:00', 1, 'IN_BOTH'),
      (101, 1, '2026-01-03 00:00:00', 1, 'IN_CHILD'),
      (102, 2, '2026-01-04 00:00:00', 1, 'IN_NONE'),
      (103, 2, '2026-01-02 00:00:00', 1, 'DELETED'),
      (104, 2, '2026-01-05 00:00:00', 2, 'IN_GROUP');

    CREATE TABLE collectionItems (collectionID INT, itemID INT);
    INSERT INTO collectionItems VALUES (10, 100), (11, 100), (11, 101), (10, 103);

    CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY, dateDeleted DEFAULT CURRENT_TIMESTAMP);
    INSERT INTO deletedItems (itemID) VALUES (103);

    CREATE TABLE fields (fieldID INTEGER PRIMARY KEY, fieldName TEXT);
    INSERT INTO fields VALUES (1, 'title');
    CREATE TABLE itemTypeFields (itemTypeID INT, fieldID INT, orderIndex INT);
    INSERT INTO itemTypeFields VALUES (1, 1, 1), (2, 1, 1);
    CREATE TABLE itemDataValues (valueID INTEGER PRIMARY KEY, value);
    INSERT INTO itemDataValues VALUES (1, 'A Book');
    CREATE TABLE itemData (itemID INT, fieldID INT, valueID INT);
    INSERT INTO itemData VALUES (100, 1, 1);

    CREATE TABLE creators (creatorID INTEGER PRIMARY KEY, firstName TEXT, lastName TEXT);
    INSERT INTO creators VALUES (1, 'Ada', 'Lovelace');
    CREATE TABLE creatorTypes (creatorTypeID INTEGER PRIMARY KEY, creatorType TEXT);
    INSERT INTO creatorTypes VALUES (1, 'author');
    CREATE TABLE itemCreators (itemID INT, creatorID INT, creatorTypeID INT, orderIndex INT);
    INSERT INTO itemCreators VALUES (100, 1, 1, 0);
  `);
  db.close();
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const read = (key: string, parentKey: string) => withZoteroDb(dataDir, async db =>
  getCollection(db, { name: key, key, parentKey, version: 0 })
);

const seconds = (date: string) => Date.parse(`${date}T00:00:00Z`) / 1000;

test('reads a collection', async () => {
  const { items, version } = await read('PARENT', '1');
  assert.deepEqual(items.map(item => item.key), ['IN_BOTH']);
  assert.equal(items[0].type, 'book');
  assert.equal(items[0].title, 'A Book');
  assert.deepEqual(items[0].author, [{ given: 'Ada', family: 'Lovelace' }]);
  // every collection the item is in, not just the one being read
  assert.deepEqual([...items[0].collectionKeys].sort(), ['1', 'CHILD', 'PARENT']);
  assert.equal(version, seconds('2026-01-02'));
});

test('reads a nested collection', async () => {
  const { items, version } = await read('CHILD', 'PARENT');
  assert.deepEqual(items.map(item => item.key), ['IN_BOTH', 'IN_CHILD']);
  assert.equal(version, seconds('2026-01-03'));
});

test('reads a library', async () => {
  const { items, version } = await read('1', '');
  assert.deepEqual(items.map(item => item.key), ['IN_BOTH', 'IN_CHILD', 'IN_NONE']);
  assert.equal(version, seconds('2026-01-04'));
});
