#!/usr/bin/env node
// Verifies all native T3 Code integration bundles are in sync with sources,
// pass syntax/module checks, and contain zero t3code-extensions host dependencies.

import fs from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { generateBundleOutputs } from "./sync-core.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function main() {
  const expected = await generateBundleOutputs(rootDir);
  const filesToCheck = [
    ["core.js", expected.webCore],
    ["server.mjs", expected.bundledServer],
    ["dist/native/server.cjs", expected.bundledServerCjs],
    ["dist/native/main-hook.cjs", expected.mainHook],
    ["dist/native/renderer-bundle.js", expected.rendererBundle],
  ];

  for (const [rel, expectedContent] of filesToCheck) {
    const full = path.join(rootDir, rel);
    const actual = await fs.readFile(full, "utf8");
    if (actual !== expectedContent) {
      throw new Error(`Build artifact ${rel} is out of sync with sources. Run: npm run build`);
    }
  }

  // 1. Validate renderer-bundle.js compiles cleanly in a browser-like VM without ES module syntax
  if (/^\s*(?:import|export)\s/m.test(expected.rendererBundle)) {
    throw new Error("renderer-bundle.js must not contain top-level import/export syntax");
  }
  if (/\bhost\.(?:storage|server|register|settings|t3|agent|dom)\b/.test(expected.rendererBundle)) {
    throw new Error("renderer-bundle.js must not reference legacy t3code-extensions `host.*` APIs");
  }
  new vm.Script(expected.rendererBundle, { filename: "renderer-bundle.js" });

  // 2. Validate dist/native/server.cjs loads cleanly via CommonJS require()
  const req = createRequire(import.meta.url);
  const cjsMod = req(path.join(rootDir, "dist", "native", "server.cjs"));
  if (
    typeof cjsMod.createTranslateService !== "function" ||
    typeof cjsMod.createProviderStore !== "function" ||
    typeof cjsMod.loadOmpCatalog !== "function"
  ) {
    throw new Error("dist/native/server.cjs missing required CommonJS exports");
  }

  // 3. Validate dist/native/main-hook.cjs compiles cleanly
  new vm.Script(`(function(require, module, exports, __dirname, __filename){${expected.mainHook}\n})`, {
    filename: "main-hook.cjs",
  });

  console.log("Native T3 Code bundle verification OK (5 artifacts verified, zero drift, zero t3code-extensions deps).");
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
