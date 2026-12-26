/*
 * metadata.test.ts
 *
 * Copyright (C) 2026 by Posit Software, PBC
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { quartoProjectConfig } from "../src/metadata";

// fake `quarto inspect`: reports no project for a document outside a project,
// fails when _quarto.yml is missing or invalid, otherwise reports every config
// file named in _quarto.yml
function fakeQuarto(projectDir: string) {
  const fake = {
    calls: 0,
    run: (_options: unknown, ...args: string[]) => {
      fake.calls++;
      const quartoYml = path.join(projectDir, "_quarto.yml");
      if (!fs.existsSync(quartoYml)) {
        // a document outside a project is inspected on its own
        if (args.length > 1) {
          return JSON.stringify({ formats: {} });
        }
        throw new Error("No project found");
      }
      const yml = fs.readFileSync(quartoYml, "utf-8");
      if (yml.includes("invalid")) {
        throw new Error("Invalid _quarto.yml");
      }
      const extra = yml.split("\n").map(line => line.replace(/^\s*-\s*/, "").trim()).filter(line => line.endsWith(".yml"));
      const project = {
        dir: projectDir,
        config: { project: { type: "default", preview: { serve: {} } }, format: "html" },
        files: { input: [], config: [quartoYml, ...extra.map(file => path.join(projectDir, file))] },
      };
      return JSON.stringify(args.length > 1 ? { project } : project);
    },
  };
  return fake;
}

let mtime = 1700000000;
function write(file: string, text: string) {
  fs.writeFileSync(file, text);
  // give every write a distinct modification time
  mtime += 10;
  fs.utimesSync(file, mtime, mtime);
}

function withProject(fn: (dir: string, doc: string) => Promise<void>) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quarto-core-metadata-"));
    try {
      const doc = path.join(dir, "doc.qmd");
      write(doc, "# Hello\n");
      await fn(dir, doc);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("runs inspect again after a listed config file is deleted", withProject(async (dir, doc) => {
  const quarto = fakeQuarto(dir);
  write(path.join(dir, "_quarto-draft.yml"), "title: draft\n");
  write(path.join(dir, "_quarto.yml"), "metadata-files:\n  - _quarto-draft.yml\n");

  for (const file of [dir, doc]) {
    quarto.calls = 0;
    const before = await quartoProjectConfig(quarto.run, file);
    assert.equal(before?.files.config?.length, 2);
    assert.equal(quarto.calls, 1);
  }

  fs.rmSync(path.join(dir, "_quarto-draft.yml"));
  write(path.join(dir, "_quarto.yml"), "project:\n  type: default\n");

  for (const file of [dir, doc]) {
    quarto.calls = 0;
    const after = await quartoProjectConfig(quarto.run, file);
    assert.deepEqual(after?.files.config, [path.join(dir, "_quarto.yml")]);
    assert.equal(quarto.calls, 1);
  }
}));

test("finds the project again after _quarto.yml is removed and put back", withProject(async (dir, doc) => {
  const quarto = fakeQuarto(dir);
  const quartoYml = path.join(dir, "_quarto.yml");
  write(quartoYml, "project:\n  type: default\n");

  for (const file of [dir, doc]) {
    assert.equal((await quartoProjectConfig(quarto.run, file))?.dir, dir);
  }

  fs.rmSync(quartoYml);
  for (const file of [dir, doc]) {
    assert.equal(await quartoProjectConfig(quarto.run, file), undefined);
  }

  write(quartoYml, "project:\n  type: default\n");
  for (const file of [dir, doc]) {
    assert.equal((await quartoProjectConfig(quarto.run, file))?.dir, dir);
  }
}));

test("finds the project again after an invalid _quarto.yml is corrected", withProject(async (dir, doc) => {
  const quarto = fakeQuarto(dir);
  const quartoYml = path.join(dir, "_quarto.yml");
  write(quartoYml, "invalid: [\n");

  for (const file of [dir, doc]) {
    assert.equal(await quartoProjectConfig(quarto.run, file), undefined);
  }

  write(quartoYml, "project:\n  type: default\n");
  for (const file of [dir, doc]) {
    assert.equal((await quartoProjectConfig(quarto.run, file))?.dir, dir);
  }
}));

test("runs inspect once for an unchanged project", withProject(async (dir, doc) => {
  const quarto = fakeQuarto(dir);
  write(path.join(dir, "_quarto.yml"), "project:\n  type: default\n");

  for (const file of [dir, doc]) {
    quarto.calls = 0;
    for (let i = 0; i < 3; i++) {
      assert.equal((await quartoProjectConfig(quarto.run, file))?.dir, dir);
    }
    assert.equal(quarto.calls, 1);
  }
}));

test("runs inspect once for a document with no project", withProject(async (dir, doc) => {
  const quarto = fakeQuarto(dir);
  for (let i = 0; i < 3; i++) {
    assert.equal(await quartoProjectConfig(quarto.run, doc), undefined);
  }
  assert.equal(quarto.calls, 1);
}));
