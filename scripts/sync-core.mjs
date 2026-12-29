#!/usr/bin/env node
// Builds all runtime artifacts from src/ + web/ + styles.css:
// - core.js                       (browser-safe shared core)
// - server.mjs                    (single-file ESM backend for Node tests & optional HTTP daemon)
// - dist/native/server.cjs        (single-file CommonJS backend for T3 Code Electron main process)
// - dist/native/main-hook.cjs     (Electron main process hook loaded from boot.cjs)
// - dist/native/renderer-bundle.js (self-contained renderer IIFE with embedded CSS)

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function extractNodeImports(source) {
  const imports = [];
  const bodyLines = [];
  for (const line of source.replace(/\r\n/g, "\n").split("\n")) {
    const trimmed = line.trim();
    if (/^import\s+.+\s+from\s+["']node:[^"']+["'];?$/.test(trimmed)) {
      imports.push(trimmed);
    } else {
      bodyLines.push(line);
    }
  }
  return { imports, body: bodyLines.join("\n").trim() };
}

function dedupeImports(importLists) {
  const seen = new Set();
  const out = [];
  for (const list of importLists) {
    for (const line of list) {
      const normalized = line.endsWith(";") ? line : `${line};`;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
      }
    }
  }
  return out;
}

function esmImportToCjsRequire(importLine) {
  const named = importLine.match(/^import\s+\{([^}]+)\}\s+from\s+["'](node:[^"']+)["'];?$/);
  if (named) {
    return `const {${named[1]}} = require("${named[2]}");`;
  }
  const def = importLine.match(/^import\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+["'](node:[^"']+)["'];?$/);
  if (def) {
    return `const ${def[1]} = require("${def[2]}");`;
  }
  throw new Error(`Unsupported ESM import in server bundle: ${importLine}`);
}

function stripExportsAndCollectNames(source) {
  const exported = [];
  const transformed = source.replace(
    /^export\s+(async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/gm,
    (_m, asyncKw, name) => {
      exported.push(name);
      return `${asyncKw || ""}function ${name}(`;
    },
  );
  return { code: transformed, exported };
}

export async function generateBundleOutputs(baseDir = rootDir) {
  const [
    coreSrc,
    ompSrc,
    providerStoreSrc,
    serverSrc,
    mainHookSrc,
    stylesCss,
    labelsSrc,
    clientSrc,
    composerSrc,
    messagesSrc,
    nativeSettingsSrc,
    nativeEntrySrc,
  ] = await Promise.all([
    fs.readFile(path.join(baseDir, "src", "core.js"), "utf8"),
    fs.readFile(path.join(baseDir, "src", "omp.mjs"), "utf8"),
    fs.readFile(path.join(baseDir, "src", "provider-store.mjs"), "utf8"),
    fs.readFile(path.join(baseDir, "src", "server-impl.mjs"), "utf8"),
    fs.readFile(path.join(baseDir, "src", "native-main-hook.cjs"), "utf8"),
    fs.readFile(path.join(baseDir, "styles.css"), "utf8"),
    fs.readFile(path.join(baseDir, "web", "labels.js"), "utf8"),
    fs.readFile(path.join(baseDir, "web", "client.js"), "utf8"),
    fs.readFile(path.join(baseDir, "web", "composer.js"), "utf8"),
    fs.readFile(path.join(baseDir, "web", "messages.js"), "utf8"),
    fs.readFile(path.join(baseDir, "web", "native-settings.js"), "utf8"),
    fs.readFile(path.join(baseDir, "web", "native-entry.js"), "utf8"),
  ]);

  const webCore = [
    "// AUTO-GENERATED from src/core.js by scripts/sync-core.mjs. Do not edit directly.",
    "",
    coreSrc.trim(),
    "",
  ].join("\n");

  const ompParts = extractNodeImports(ompSrc);
  const storeParts = extractNodeImports(providerStoreSrc);
  const srvParts = extractNodeImports(serverSrc);
  const mergedImports = dedupeImports([ompParts.imports, storeParts.imports, srvParts.imports]);

  const bundledServer = [
    "// AUTO-GENERATED single-file ESM backend for t3-translate-bridge.",
    "// Built from src/core.js + src/omp.mjs + src/provider-store.mjs + src/server-impl.mjs via scripts/sync-core.mjs.",
    "",
    ...mergedImports,
    "",
    "// --- begin src/core.js ---",
    coreSrc.trim(),
    "// --- end src/core.js ---",
    "",
    "// --- begin src/omp.mjs ---",
    ompParts.body,
    "// --- end src/omp.mjs ---",
    "",
    "// --- begin src/provider-store.mjs ---",
    storeParts.body,
    "// --- end src/provider-store.mjs ---",
    "",
    "// --- begin src/server-impl.mjs ---",
    srvParts.body,
    "// --- end src/server-impl.mjs ---",
    "",
  ].join("\n");

  const cjsRequires = mergedImports.map(esmImportToCjsRequire);
  const ompCjs = stripExportsAndCollectNames(ompParts.body);
  const storeCjs = stripExportsAndCollectNames(storeParts.body);
  const srvCjs = stripExportsAndCollectNames(srvParts.body);
  const allCjsExports = [...new Set([...ompCjs.exported, ...storeCjs.exported, ...srvCjs.exported])];

  const bundledServerCjs = [
    "// AUTO-GENERATED single-file CommonJS backend for native T3 Code Electron main process.",
    "// Built from src/core.js + src/omp.mjs + src/provider-store.mjs + src/server-impl.mjs via scripts/sync-core.mjs.",
    '"use strict";',
    "",
    ...cjsRequires,
    "",
    "// --- begin src/core.js ---",
    coreSrc.trim(),
    "// --- end src/core.js ---",
    "",
    "// --- begin src/omp.mjs ---",
    ompCjs.code,
    "// --- end src/omp.mjs ---",
    "",
    "// --- begin src/provider-store.mjs ---",
    storeCjs.code,
    "// --- end src/provider-store.mjs ---",
    "",
    "// --- begin src/server-impl.mjs ---",
    srvCjs.code,
    "// --- end src/server-impl.mjs ---",
    "",
    `module.exports = { ${allCjsExports.join(", ")} };`,
    "",
  ].join("\n");

  const rendererBundle = [
    "// AUTO-GENERATED self-contained native renderer bundle for T3 Code.",
    "// Built via scripts/sync-core.mjs. Zero external dependencies.",
    "(function () {",
    '  "use strict";',
    "",
    `  const T3TB_EMBEDDED_CSS = ${JSON.stringify(stylesCss.trim())};`,
    "",
    "  // --- begin src/core.js ---",
    coreSrc.trim(),
    "  // --- end src/core.js ---",
    "",
    "  // --- begin web/labels.js ---",
    labelsSrc.trim(),
    "  // --- end web/labels.js ---",
    "",
    "  // --- begin web/client.js ---",
    clientSrc.trim(),
    "  // --- end web/client.js ---",
    "",
    "  // --- begin web/composer.js ---",
    composerSrc.trim(),
    "  // --- end web/composer.js ---",
    "",
    "  // --- begin web/messages.js ---",
    messagesSrc.trim(),
    "  // --- end web/messages.js ---",
    "",
    "  // --- begin web/native-settings.js ---",
    nativeSettingsSrc.trim(),
    "  // --- end web/native-settings.js ---",
    "",
    "  // --- begin web/native-entry.js ---",
    nativeEntrySrc.trim(),
    "  // --- end web/native-entry.js ---",
    "",
    "  startNativeTranslateBridge(T3TB_EMBEDDED_CSS);",
    "})();",
    "",
  ].join("\n");

  return {
    webCore,
    bundledServer,
    bundledServerCjs,
    mainHook: mainHookSrc,
    rendererBundle,
  };
}

async function main() {
  const outputs = await generateBundleOutputs(rootDir);
  const nativeDir = path.join(rootDir, "dist", "native");
  await fs.mkdir(nativeDir, { recursive: true });
  await Promise.all([
    fs.writeFile(path.join(rootDir, "core.js"), outputs.webCore, "utf8"),
    fs.writeFile(path.join(rootDir, "server.mjs"), outputs.bundledServer, "utf8"),
    fs.writeFile(path.join(nativeDir, "server.cjs"), outputs.bundledServerCjs, "utf8"),
    fs.writeFile(path.join(nativeDir, "main-hook.cjs"), outputs.mainHook, "utf8"),
    fs.writeFile(path.join(nativeDir, "renderer-bundle.js"), outputs.rendererBundle, "utf8"),
  ]);
  console.log("Built core.js, server.mjs, and dist/native/{server.cjs,main-hook.cjs,renderer-bundle.js}");
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
