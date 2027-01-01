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
import { collectionSQL, getCollection } from '../src/core/zotero/local/source';

let tmp: string;
let dataDir: string;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zotero-source-test-'));
  process.env.HOME = tmp;
  process.env.XDG_CACHE_HOME = path.join(tmp, 'cache');
  process.env.LOCALAPPDATA = path.join(tmp, 'cache');

  dataDir = path.join(tmp, 'Zotero');
  fs.mkdirSync(dataDir);
  const db = new DatabaseSync(path.join(dataDir, 'zotero.sqlite'));
  db.exec(`
    PRAGMA journal_mode=WAL;

    CREATE TABLE libraries (
      libraryID INTEGER PRIMARY KEY,
      type TEXT NOT NULL,
      version INT NOT NULL DEFAULT 0
    );
    CREATE TABLE collections (
      collectionID INTEGER PRIMARY KEY,
      collectionName TEXT NOT NULL,
      parentCollectionID INT DEFAULT NULL,
      clientDateModified TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      libraryID INT NOT NULL,
      key TEXT NOT NULL,
      version INT NOT NULL DEFAULT 0
    );
    CREATE TABLE itemTypes (
      itemTypeID INTEGER PRIMARY KEY,
      typeName TEXT
    );
    CREATE TABLE items (
      itemID INTEGER PRIMARY KEY,
      itemTypeID INT NOT NULL,
      clientDateModified TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      libraryID INT NOT NULL,
      key TEXT NOT NULL,
      version INT NOT NULL DEFAULT 0
    );
    CREATE TABLE collectionItems (
      collectionID INT NOT NULL,
      itemID INT NOT NULL,
      orderIndex INT NOT NULL DEFAULT 0,
      PRIMARY KEY (collectionID, itemID)
    );
    CREATE TABLE fields (
      fieldID INTEGER PRIMARY KEY,
      fieldName TEXT
    );
    CREATE TABLE itemTypeFields (
      itemTypeID INT,
      fieldID INT,
      orderIndex INT
    );
    CREATE TABLE itemDataValues (
      valueID INTEGER PRIMARY KEY,
      value TEXT
    );
    CREATE TABLE itemData (
      itemID INT,
      fieldID INT,
      valueID INT
    );
    CREATE TABLE deletedItems (
      itemID INTEGER PRIMARY KEY,
      dateDeleted TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE creators (
      creatorID INTEGER PRIMARY KEY,
      firstName TEXT,
      lastName TEXT
    );
    CREATE TABLE creatorTypes (
      creatorTypeID INTEGER PRIMARY KEY,
      creatorType TEXT
    );
    CREATE TABLE itemCreators (
      itemID INT NOT NULL,
      creatorID INT NOT NULL,
      creatorTypeID INT NOT NULL,
      orderIndex INT NOT NULL DEFAULT 0
    );

    INSERT INTO libraries (libraryID, type, version) VALUES (1, 'user', 1);

    INSERT INTO collections (collectionID, collectionName, parentCollectionID, libraryID, key, version)
    VALUES
      (10, 'Subcollection', NULL, 1, 'SUBCOLL1', 1),
      (11, 'Nested Subcollection', 10, 1, 'SUBCOLL2', 1),
      (12, 'Empty Subcollection', NULL, 1, 'EMPTYCOL', 1),
      (13, 'Shared A', NULL, 1, 'SHAREDA1', 1),
      (14, 'Shared B', NULL, 1, 'SHAREDB1', 1);

    INSERT INTO itemTypes (itemTypeID, typeName)
    VALUES
      (1, 'journalArticle'),
      (2, 'book'),
      (3, 'attachment'),
      (4, 'note');

    INSERT INTO fields (fieldID, fieldName) VALUES (1, 'title');
    INSERT INTO itemTypeFields (itemTypeID, fieldID, orderIndex)
    VALUES
      (1, 1, 1),
      (2, 1, 1);

    INSERT INTO items (itemID, itemTypeID, libraryID, key, version)
    VALUES
      (100, 1, 1, 'ITEM_SUB', 1),
      (101, 2, 1, 'ITEM_TOP', 1),
      (102, 1, 1, 'ITEM_DEL', 1),
      (103, 3, 1, 'ITEM_ATT', 1),
      (104, 4, 1, 'ITEM_NOT', 1),
      (105, 2, 1, 'ITEM_NST', 1);

    INSERT INTO itemDataValues (valueID, value)
    VALUES
      (1, 'Subcollection Article'),
      (2, 'Top-Level Book'),
      (3, 'Deleted Article'),
      (4, 'Nested Book');

    INSERT INTO itemData (itemID, fieldID, valueID)
    VALUES
      (100, 1, 1),
      (101, 1, 2),
      (102, 1, 3),
      (105, 1, 4);

    INSERT INTO deletedItems (itemID) VALUES (102);

    INSERT INTO collectionItems (collectionID, itemID, orderIndex)
    VALUES
      (10, 100, 0),
      (10, 102, 1),
      (10, 103, 2),
      (10, 104, 3),
      (11, 105, 0),
      (13, 101, 0),
      (14, 101, 0);
  `);
  db.close();
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('collectionSQL queries items in a sub-collection', async () => {
  const rows = await withZoteroDb(dataDir, async db =>
    db.all(...collectionSQL({
      name: 'Subcollection',
      key: 'SUBCOLL1',
      parentKey: '1',
      version: 1
    })) as Array<Record<string, unknown>>
  );

  const keys = [...new Set(rows.map(r => r.key))];
  assert.deepEqual(keys, ['ITEM_SUB']);

  const byName = new Map(rows.map(r => [r.name, r.value]));
  assert.equal(byName.get('type'), 'journalArticle');
  assert.equal(byName.get('title'), 'Subcollection Article');
  assert.equal(byName.get('libraryID'), '1');
  assert.equal(byName.get('collectionKeys'), '1,SUBCOLL1');
});

test('collectionSQL queries items in a nested sub-collection', async () => {
  const rows = await withZoteroDb(dataDir, async db =>
    db.all(...collectionSQL({
      name: 'Nested Subcollection',
      key: 'SUBCOLL2',
      parentKey: 'SUBCOLL1',
      version: 1
    })) as Array<Record<string, unknown>>
  );

  const keys = [...new Set(rows.map(r => r.key))];
  assert.deepEqual(keys, ['ITEM_NST']);

  const byName = new Map(rows.map(r => [r.name, r.value]));
  assert.equal(byName.get('type'), 'book');
  assert.equal(byName.get('title'), 'Nested Book');
  assert.equal(byName.get('collectionKeys'), '1,SUBCOLL2');
});

test('collectionSQL returns no rows for an empty sub-collection', async () => {
  const rows = await withZoteroDb(dataDir, async db =>
    db.all(...collectionSQL({
      name: 'Empty Subcollection',
      key: 'EMPTYCOL',
      parentKey: '1',
      version: 1
    }))
  );

  assert.deepEqual(rows, []);
});

test('collectionSQL queries items in a top-level library', async () => {
  const rows = await withZoteroDb(dataDir, async db =>
    db.all(...collectionSQL({
      name: 'My Library',
      key: '1',
      parentKey: '',
      version: 1
    })) as Array<Record<string, unknown>>
  );

  const keys = [...new Set(rows.map(r => r.key))];
  assert.deepEqual(keys, ['ITEM_NST', 'ITEM_SUB', 'ITEM_TOP']);
});

test('getCollection reads the items and version of a sub-collection', async () => {
  const collection = await withZoteroDb(dataDir, async db =>
    getCollection(db, { name: 'Shared A', key: 'SHAREDA1', parentKey: '1', version: 1 })
  );

  assert.ok(collection.version > 1);
  assert.deepEqual(collection.items.map(item => item.key), ['ITEM_TOP']);
  assert.deepEqual([...collection.items[0].collectionKeys].sort(), ['1', 'SHAREDA1', 'SHAREDB1']);
});
