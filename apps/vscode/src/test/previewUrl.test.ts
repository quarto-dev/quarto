/*
 * previewUrl.test.ts
 *
 * Copyright (C) 2022-2026 by Posit Software, PBC
 */

import * as assert from "assert";
import { previewUrls } from "../providers/preview/preview-url";

suite("Preview URLs", function () {
  test("detects the public HTTPS URL without localhost output", function () {
    const url = "https://lab.example.invalid/proxy/6347/";
    assert.deepStrictEqual(
      previewUrls(
        `Output created: document.html\n\nBrowse at ${url}\n`,
        "https://lab.example.invalid/proxy/{{port}}/"
      ),
      { previewUrl: url, previewCommandUrl: "http://127.0.0.1:6347" }
    );
  });

  test("uses the preview port rather than the local code-server port", function () {
    const url = "http://localhost:8080/proxy/5805/";
    assert.deepStrictEqual(
      previewUrls(`Browse at ${url}\n`, "http://localhost:8080/proxy/{{port}}/"),
      { previewUrl: url, previewCommandUrl: "http://127.0.0.1:5805" }
    );
  });

  test("preserves paths, queries and fragments in proxy URLs", function () {
    for (const template of [
      "https://lab.example.invalid/proxy/{{port}}/",
      "https://lab.example.invalid/proxy/{{port}}",
      "https://preview-{{port}}.example.invalid",
    ]) {
      const url = template.replace(/\/$/, "").replace("{{port}}", "6347") +
        "/chapter%20one.html?mode=preview#section";
      assert.deepStrictEqual(previewUrls(`Browse at ${url}\r\n`, template), {
        previewUrl: url,
        previewCommandUrl: "http://127.0.0.1:6347",
      });
    }
  });

  test("keeps local URLs working with and without a startup label", function () {
    for (const host of ["localhost", "127.0.0.1"]) {
      const url = `http://${host}:6347/document.html`;
      for (const prefix of ["Browse at ", "Listening on ", ""]) {
        assert.deepStrictEqual(previewUrls(`${prefix}${url}\n`), {
          previewUrl: url,
          previewCommandUrl: url,
        });
      }
    }
  });

  test("keeps the local control URL when a separate public URL is logged", function () {
    assert.deepStrictEqual(
      previewUrls(
        "Preview server: http://localhost:6347/\n" +
        "Browse at https://lab.example.invalid/session/p/token/\n"
      ),
      {
        previewUrl: "https://lab.example.invalid/session/p/token/",
        previewCommandUrl: "http://localhost:6347/",
      }
    );
  });

  test("prefers the alternate preview service for control requests", function () {
    assert.deepStrictEqual(
      previewUrls(
        "Preview service running (4567)\n" +
        "Listening on https://lab.example.invalid/proxy/6347/\n",
        "https://lab.example.invalid/proxy/{{port}}/"
      ),
      {
        previewUrl: "https://lab.example.invalid/proxy/6347/",
        previewCommandUrl: "http://127.0.0.1:4567",
      }
    );
  });

  test("waits for a complete URL when output arrives in chunks", function () {
    const output = "Output created: document.html\nBrowse at https://lab.example.invalid/proxy/6347/chapter.html\n";
    for (let length = 0; length < output.length; length++) {
      assert.strictEqual(previewUrls(output.slice(0, length)), undefined);
    }
    assert.strictEqual(
      previewUrls(output)?.previewUrl,
      "https://lab.example.invalid/proxy/6347/chapter.html"
    );
  });

  test("does not treat unrelated remote URLs as preview startup", function () {
    assert.strictEqual(previewUrls("See https://quarto.org/docs/\n"), undefined);
    assert.strictEqual(previewUrls("Preview service running (4567)\n"), undefined);
  });

  test("does not map a URL that differs from the configured proxy", function () {
    const url = "https://labXexample.invalid/proxy/6347/";
    assert.deepStrictEqual(
      previewUrls(`Browse at ${url}\n`, "https://lab.example.invalid/proxy/{{port}}/"),
      { previewUrl: url, previewCommandUrl: url }
    );
  });
});
