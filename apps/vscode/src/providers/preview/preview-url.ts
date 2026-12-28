/*
 * preview-url.ts
 *
 * Copyright (C) 2022-2026 by Posit Software, PBC
 */

export const kLocalPreviewRegex =
  /(http:\/\/(?:localhost|127\.0\.0\.1):\d+\/?[^\s]*)/;

export function previewUrls(output: string, proxyUri?: string) {
  // The output sink reads chunks, so wait for a complete line before using
  // a URL (a chunk can end in the middle of a port or proxy path).
  const completeOutput = output.slice(0, output.lastIndexOf("\n") + 1);
  const localUrl = completeOutput.match(kLocalPreviewRegex)?.[1];
  const browseUrl = completeOutput.match(
    /(?:Browse at|Listening on)[ \t]+(https?:\/\/[^\s]+)/
  )?.[1];
  const previewUrl = browseUrl || localUrl;
  if (!previewUrl) {
    return undefined;
  }

  const servicePort = completeOutput.match(/Preview service running \((\d+)\)/)?.[1];
  // Browser URLs can point at an authenticated proxy. Control requests run
  // in the extension host and must go directly to the local preview server.
  const previewCommandUrl = servicePort
    ? `http://127.0.0.1:${servicePort}`
    : localProxyUrl(previewUrl, proxyUri) || localUrl || previewUrl;

  return { previewUrl, previewCommandUrl };
}

function localProxyUrl(url: string, proxyUri?: string) {
  const parts = proxyUri?.replace(/\/$/, "").split("{{port}}");
  if (!parts || parts.length !== 2) {
    return undefined;
  }

  const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `^${escapeRegex(parts[0])}(\\d+)${escapeRegex(parts[1])}(?:[/?#]|$)`
  );
  const port = url.match(pattern)?.[1];
  return port ? `http://127.0.0.1:${port}` : undefined;
}
