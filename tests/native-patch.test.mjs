import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  applyBootPatch,
  applyPreloadPatch,
  computeAsarIntegrity,
  detectT3CodeAsarPath,
  inspectAsarStatus,
  patchAsarFile,
  readAsar,
  readAsarEntryBuffer,
  stripMarkedBlock,
  unpatchAsarFile,
} from "../scripts/patch-t3code.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nativeDir = path.join(rootDir, "dist", "native");

function unpackedEntries(asarPath) {
  const entries = {};
  function visit(node, prefix) {
    for (const [name, child] of Object.entries(node.files)) {
      const { files, ...metadata } = child;
      if (child.unpacked) entries[prefix + name] = metadata;
      if (files) visit(child, prefix + name + "/");
    }
  }
  visit(readAsar(asarPath).header, "");
  return entries;
}

async function buildMinimalAsar(destPath, filesMap, unpacked = {}) {
  const header = { files: {} };
  const chunks = [];
  let offset = 0;

  function insert(relPath, content) {
    const parts = relPath.split("/");
    let cur = header;
    for (let i = 0; i < parts.length - 1; i += 1) {
      if (!cur.files[parts[i]]) cur.files[parts[i]] = { files: {} };
      cur = cur.files[parts[i]];
    }
    const buf = Buffer.from(content, "utf8");
    cur.files[parts[parts.length - 1]] = {
      size: buf.length,
      offset: String(offset),
      integrity: computeAsarIntegrity(buf),
    };
    chunks.push(buf);
    offset += buf.length;
  }

  for (const [k, v] of Object.entries(filesMap)) {
    insert(k, v);
  }

  for (const [name, content] of Object.entries(unpacked)) {
    const buf = Buffer.from(content);
    header.files[name] = { unpacked: true, executable: true, size: buf.length, integrity: computeAsarIntegrity(buf) };
    await fsp.mkdir(`${destPath}.unpacked`, { recursive: true });
    await fsp.writeFile(path.join(`${destPath}.unpacked`, name), buf);
  }

  const jsonBuf = Buffer.from(JSON.stringify(header), "utf8");
  const aligned = Math.ceil(jsonBuf.length / 4) * 4;
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(8 + aligned, 4);
  prefix.writeUInt32LE(4 + aligned, 8);
  prefix.writeUInt32LE(jsonBuf.length, 12);

  await fsp.writeFile(destPath, Buffer.concat([prefix, jsonBuf, Buffer.alloc(aligned - jsonBuf.length), ...chunks]));
}

test("dist/native/server.cjs loads via CommonJS and translates via mock fetch", async () => {
  const req = createRequire(import.meta.url);
  const cjs = req(path.join(nativeDir, "server.cjs"));
  assert.equal(typeof cjs.createTranslateService, "function");

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "t3tb-cjs-"));
  try {
    const svc = cjs.createTranslateService({
      dataDir: tmpDir,
      loadCatalog: async () => ({
        agentDir: tmpDir,
        source: "mock",
        providers: [
          { id: "vulture", baseUrl: "https://api.example.com/v1", api: "openai-completions", hasApiKey: true, models: [{ id: "deepseek-v4.1-flash" }] },
        ],
        internalProviders: [
          { id: "vulture", baseUrl: "https://api.example.com/v1", api: "openai-completions", apiKey: "test-key", hasApiKey: true, headers: {}, models: [{ id: "deepseek-v4.1-flash" }] },
        ],
        defaultSelection: { providerId: "vulture", modelId: "deepseek-v4.1-flash", reason: "omp:smol" },
        warnings: [],
      }),
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content: "Fix the auth bug" } }] }),
      }),
    });

    const cat = await svc.getOmpProviders({});
    assert.equal(cat.defaultSelection.modelId, "deepseek-v4.1-flash");
    const res = await svc.translatePrompt({ text: "修复登录认证问题" });
    assert.equal(res.translated, "Fix the auth bug");
    await svc.dispose();
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("ASAR patcher: install -> idempotent reinstall -> uninstall preserves main.cjs byte-for-byte", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "t3tb-asar-"));
  try {
    const asarPath = path.join(tmpDir, "app.asar");
    const origBoot = '// src/boot.ts\nrequire("./compileCache.cjs");\nrequire("./main.cjs");\n';
    const origPreload = 'const electron = require("electron");\nelectron.contextBridge.exposeInMainWorld("desktopBridge", {});\n//# sourceMappingURL=preload.cjs.map\n';
    const origMain = '// [t3-bg-patch v1] existing tray patch must stay byte-identical!\nconsole.log("main");\n';

    await buildMinimalAsar(asarPath, {
      "package.json": JSON.stringify({ name: "t3code", version: "0.1.17", main: "apps/desktop/dist-electron/boot.cjs" }),
      "apps/desktop/dist-electron/boot.cjs": origBoot,
      "apps/desktop/dist-electron/preload.cjs": origPreload,
      "apps/desktop/dist-electron/main.cjs": origMain,
    }, { "host.node": "unpacked binary" });

    const original = await fsp.readFile(asarPath);
    const metadata = unpackedEntries(asarPath);
    assert.equal(metadata["host.node"].unpacked, true);
    function checkHost() {
      assert.deepEqual(unpackedEntries(asarPath), metadata);
      assert.deepEqual(readAsarEntryBuffer(asarPath, "host.node"), Buffer.from("unpacked binary"));
      assert.deepEqual(fs.readFileSync(`${asarPath}.t3tb-orig`), original);
    }

    assert.equal(inspectAsarStatus(asarPath).installed, false);

    // First install
    const r1 = await patchAsarFile(asarPath, nativeDir);
    assert.equal(r1.status, "installed");
    checkHost();
    assert.equal(r1.check.installed, true);
    assert.equal(readAsarEntryBuffer(asarPath, "apps/desktop/dist-electron/main.cjs").toString("utf8"), origMain);
    assert.ok(readAsarEntryBuffer(asarPath, "apps/desktop/dist-electron/boot.cjs").toString("utf8").includes("main-hook.cjs"));
    assert.ok(readAsarEntryBuffer(asarPath, "apps/desktop/dist-electron/preload.cjs").toString("utf8").includes("__t3tbBridge"));

    // Idempotent second install must NOT duplicate markers
    const r2 = await patchAsarFile(asarPath, nativeDir);
    assert.equal(r2.status, "installed");
    checkHost();
    const preloadAfter2 = readAsarEntryBuffer(asarPath, "apps/desktop/dist-electron/preload.cjs").toString();
    assert.equal(preloadAfter2.split("[t3-translate-bridge:start]").length, 2);
    const bootAfter2 = readAsarEntryBuffer(asarPath, "apps/desktop/dist-electron/boot.cjs").toString("utf8");
    assert.equal(bootAfter2.split("[t3-translate-bridge:start]").length, 2);

    // Uninstall cleanly restores boot/preload and removes t3-translate-bridge dir while preserving main.cjs
    const u = await unpatchAsarFile(asarPath);
    assert.equal(u.status, "uninstalled");
    checkHost();
    const desktop = readAsar(asarPath).header.files.apps.files.desktop.files["dist-electron"];
    assert.equal("t3-translate-bridge" in desktop.files, false);
    assert.equal(readAsarEntryBuffer(asarPath, "apps/desktop/dist-electron/boot.cjs").toString().trim(), origBoot.trim());
    const restoredPreload = readAsarEntryBuffer(asarPath, "apps/desktop/dist-electron/preload.cjs").toString();
    assert.deepEqual(restoredPreload.split("\n").filter(Boolean), origPreload.split("\n").filter(Boolean));
    assert.equal(inspectAsarStatus(asarPath).installed, false);
    assert.equal(readAsarEntryBuffer(asarPath, "apps/desktop/dist-electron/main.cjs").toString("utf8"), origMain);
    assert.equal(readAsarEntryBuffer(asarPath, "apps/desktop/dist-electron/t3-translate-bridge/main-hook.cjs"), null);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Missing preload aborts installation without touching the archive or clean backup", async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "t3tb-invalid-"));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const asar = path.join(dir, "app.asar");
  await buildMinimalAsar(asar, { "apps/desktop/dist-electron/boot.cjs": 'require("./main.cjs");' });
  const original = await fsp.readFile(asar);
  await fsp.writeFile(`${asar}.t3tb-orig`, "existing backup");
  await assert.rejects(patchAsarFile(asar, nativeDir), /missing .*preload/);
  assert.deepEqual(await fsp.readFile(asar), original);
  assert.equal(await fsp.readFile(`${asar}.t3tb-orig`, "utf8"), "existing backup");
  assert.equal(fs.existsSync(`${asar}.t3tb-staged`), false);
});

test("Real T3 Code app.asar copy round-trip preserves main.cjs and unpacked metadata", async () => {
  const realAsar = detectT3CodeAsarPath();
  if (!realAsar || !fs.existsSync(realAsar)) return;

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "t3tb-real-asar-"));
  try {
    const copyPath = path.join(tmpDir, "app.asar");
    await fsp.copyFile(realAsar, copyPath);
    const metadata = unpackedEntries(copyPath);
    const origMainBuf = readAsarEntryBuffer(copyPath, "apps/desktop/dist-electron/main.cjs");
    assert.ok(origMainBuf && origMainBuf.length > 100_000);

    const installed = await patchAsarFile(copyPath, nativeDir);
    assert.equal(installed.status, "installed");
    assert.equal(installed.check.installed, true);
    assert.deepEqual(unpackedEntries(copyPath), metadata);
    const patchedMainBuf = readAsarEntryBuffer(copyPath, "apps/desktop/dist-electron/main.cjs");
    assert.ok(origMainBuf.equals(patchedMainBuf), "Real main.cjs (including t3-bg-patch) must stay byte-identical");

    const uninstalled = await unpatchAsarFile(copyPath);
    assert.equal(uninstalled.status, "uninstalled");
    assert.deepEqual(unpackedEntries(copyPath), metadata);
    const restoredMainBuf = readAsarEntryBuffer(copyPath, "apps/desktop/dist-electron/main.cjs");
    assert.ok(origMainBuf.equals(restoredMainBuf));
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("main-hook.cjs enforces origin allowlist and method allowlist on t3tb:rpc", async (t) => {
  const userData = await fsp.mkdtemp(path.join(os.tmpdir(), "t3tb-hook-"));
  t.after(() => fsp.rm(userData, { recursive: true, force: true }));
  const dir = path.join(userData, "t3-translate-bridge");
  await fsp.mkdir(dir, { mode: 0o700 });
  const configPath = path.join(dir, "providers.json");
  await fsp.writeFile(configPath, JSON.stringify({ version: 1, providers: [] }), { mode: 0o600 });
  const req = createRequire(import.meta.url);
  const Module = req("node:module");
  const handlers = new Map();
  const appListeners = new Map();
  const injectedCalls = [];

  const fakeElectron = {
    app: {
      getPath: () => userData,
      on: (ev, fn) => appListeners.set(ev, fn),
    },
    ipcMain: {
      handle: (ch, fn) => handlers.set(ch, fn),
    },
  };

  const origLoad = Module._load;
  delete global.__t3tbMainHookInstalled;
  Module._load = function (request, parent, isMain) {
    if (request === "electron") return fakeElectron;
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    const hookPath = path.join(nativeDir, "main-hook.cjs");
    delete req.cache[hookPath];
    req(hookPath);

    const rpc = handlers.get("t3tb:rpc");
    assert.equal(typeof rpc, "function");

    // 1. Untrusted origin must be rejected
    await assert.rejects(
      () => rpc({ senderFrame: { url: "https://evil.example/page" } }, { method: "getCacheStats" }),
      /untrusted origin/i,
    );

    // 2. Unknown method must be rejected
    await assert.rejects(
      () => rpc({ senderFrame: { url: "t3code://app/" } }, { method: "execShell" }),
      /unknown RPC method/i,
    );

    // 3. Trusted t3code://app/ origin succeeds for cache and independent provider registry RPCs
    const stats = await rpc({ senderFrame: { url: "t3code://app/" } }, { method: "getCacheStats" });
    assert.equal(stats.ok, true);
    const provSnap = await rpc({ senderFrame: { url: "t3code://app/" } }, { method: "getProviders" });
    assert.equal(provSnap.ok, true);
    assert.ok(Array.isArray(provSnap.providers));
    assert.deepEqual(provSnap.providers, []);
    assert.equal(provSnap.configPath, configPath);
    const data = { id: "local", baseUrl: "https://example.com/v1", apiKey: "fixture-private", models: ["m"] };
    const trusted = { senderFrame: { url: "t3code://app/" } };
    const added = await rpc(trusted, { method: "upsertProvider", data });
    assert.equal(JSON.stringify(added).includes(data.apiKey), false);
    const beforeDenied = await fsp.readFile(configPath, "utf8");
    assert.equal(JSON.parse(beforeDenied).providers[0].apiKey, data.apiKey);

    // 3b. Subframe RPC must be rejected even on trusted URL (including provider write methods)
    const mainFrame = { url: "t3code://app/" };
    const subFrame = { url: "t3code://app/" };
    await assert.rejects(
      () => rpc({ senderFrame: subFrame, sender: { mainFrame } }, { method: "getCacheStats" }),
      /subframe/i,
    );
    await assert.rejects(
      () => rpc({ senderFrame: subFrame, sender: { mainFrame } }, { method: "upsertProvider", params: { id: "x" } }),
      /subframe/i,
    );
    await assert.rejects(
      () => rpc({ senderFrame: { url: "https://evil.example/page" } }, { method: "deleteProvider", params: { id: "x" } }),
      /untrusted origin/i,
    );

    for (const event of [
      { senderFrame: subFrame, sender: { mainFrame } },
      { senderFrame: { url: "https://evil.example/" } },
      { senderFrame: mainFrame, sender: { mainFrame, getLastWebPreferences: () => ({ preload: "/preview.cjs" }) } },
    ]) {
      await assert.rejects(() => rpc(event, { method: "deleteProvider", data: { id: "local" } }), /rejected RPC/);
      assert.equal(await fsp.readFile(configPath, "utf8"), beforeDenied);
    }
    assert.deepEqual((await rpc(trusted, { method: "getProviders" })).providers, added.providers);

    // 4. web-contents-created only injects into window webContents on allowed URL
    const wcHandler = appListeners.get("web-contents-created");
    assert.equal(typeof wcHandler, "function");

    const makeFakeWc = (type, url) => {
      let onDomReady = null;
      return {
        getType: () => type,
        isDestroyed: () => false,
        getURL: () => url,
        on: (ev, fn) => {
          if (ev === "dom-ready") onDomReady = fn;
        },
        executeJavaScript: async (src) => {
          injectedCalls.push({ type, url, len: src.length });
        },
        fireReady: () => onDomReady?.(),
      };
    };

    const webviewWc = makeFakeWc("webview", "t3code://app/");
    const externalWc = makeFakeWc("window", "https://example.com/");
    const appWc = makeFakeWc("window", "t3code://app/");
    wcHandler({}, webviewWc);
    wcHandler({}, externalWc);
    wcHandler({}, appWc);
    webviewWc.fireReady();
    externalWc.fireReady();
    appWc.fireReady();

    assert.equal(injectedCalls.length, 1);
    assert.equal(injectedCalls[0].url, "t3code://app/");
    assert.ok(injectedCalls[0].len > 10_000);

    // 5. Reject non-app preload scripts (preview-pick-preload.cjs / empty) and rogue t3code:// hosts on both injection and RPC
    await assert.rejects(
      () => rpc({ senderFrame: { url: "t3code://evil/" } }, { method: "getCacheStats" }),
      /untrusted origin/i,
    );
    await assert.rejects(
      () =>
        rpc(
          {
            senderFrame: { url: "t3code://app/" },
            sender: { getLastWebPreferences: () => ({ preload: "/app/preview-pick-preload.cjs" }) },
          },
          { method: "getCacheStats" },
        ),
      /non-app preload/i,
    );
    await assert.rejects(
      () =>
        rpc(
          {
            senderFrame: { url: "t3code://app/" },
            sender: { getLastWebPreferences: () => ({ preload: "" }) },
          },
          { method: "getCacheStats" },
        ),
      /non-app preload/i,
    );
    const allowedPreloadStats = await rpc(
      {
        senderFrame: { url: "t3code://app/" },
        sender: { getLastWebPreferences: () => ({ preload: "/app/dist-electron/preload.cjs" }) },
      },
      { method: "getCacheStats" },
    );
    assert.equal(allowedPreloadStats.ok, true);

    const makePreloadWc = (preload) => {
      let onDomReady = null;
      return {
        getType: () => "window",
        isDestroyed: () => false,
        getURL: () => "t3code://app/",
        getLastWebPreferences: () => ({ preload }),
        on: (ev, fn) => {
          if (ev === "dom-ready") onDomReady = fn;
        },
        executeJavaScript: async (src) => {
          injectedCalls.push({ preload, len: src.length });
        },
        fireReady: () => onDomReady?.(),
      };
    };
    const badPreloadWc = makePreloadWc("/app/preview-pick-preload.cjs");
    const emptyPreloadWc = makePreloadWc("");
    const goodPreloadWc = makePreloadWc("/app/preload.cjs");
    wcHandler({}, badPreloadWc);
    wcHandler({}, emptyPreloadWc);
    wcHandler({}, goodPreloadWc);
    badPreloadWc.fireReady();
    emptyPreloadWc.fireReady();
    goodPreloadWc.fireReady();
    assert.equal(injectedCalls.length, 2);
    assert.equal(injectedCalls[1].preload, "/app/preload.cjs");
  } finally {
    Module._load = origLoad;
    delete global.__t3tbMainHookInstalled;
  }
});

test("patch marker helpers are strictly idempotent & server disposeSync flushes dirty cache synchronously", async () => {
  const b1 = applyBootPatch('require("./compileCache.cjs");\nrequire("./main.cjs");\n');
  const b2 = applyBootPatch(b1);
  assert.equal(b1, b2);
  assert.ok(b1.indexOf("main-hook.cjs") < b1.indexOf("./main.cjs"));
  assert.equal(stripMarkedBlock(b1).trim(), 'require("./compileCache.cjs");\nrequire("./main.cjs");');

  const p1 = applyPreloadPatch('const x = 1;\n//# sourceMappingURL=preload.cjs.map\n');
  const p2 = applyPreloadPatch(p1);
  assert.equal(p1, p2);
  assert.ok(p1.indexOf("__t3tbBridge") < p1.indexOf("sourceMappingURL"));

  // Verify process.noAsar is enabled by patch-t3code.mjs for ELECTRON_RUN_AS_NODE=1 compatibility
  assert.equal(process.noAsar, true);

  // Verify disposeSync() synchronously persists dirty cache before debounce timer fires
  const req = createRequire(import.meta.url);
  const cjs = req(path.join(nativeDir, "server.cjs"));
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "t3tb-syncflush-"));
  try {
    const svc = cjs.createTranslateService({
      dataDir: tmpDir,
      loadCatalog: async () => ({
        agentDir: tmpDir,
        source: "mock",
        providers: [{ id: "vulture", baseUrl: "https://api.example.com/v1", api: "openai-completions", hasApiKey: true, models: [{ id: "deepseek-v4.1-flash" }] }],
        internalProviders: [{ id: "vulture", baseUrl: "https://api.example.com/v1", api: "openai-completions", apiKey: "k", hasApiKey: true, headers: {}, models: [{ id: "deepseek-v4.1-flash" }] }],
        defaultSelection: { providerId: "vulture", modelId: "deepseek-v4.1-flash", reason: "omp:smol" },
        warnings: [],
      }),
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content: "Synced prompt" } }] }),
      }),
    });
    await svc.translatePrompt({ text: "测试同步刷盘" });
    svc.disposeSync();
    const cachePath = path.join(tmpDir, "translation-cache.json");
    const raw = fs.readFileSync(cachePath, "utf8");
    if (process.platform !== "win32") assert.equal(fs.statSync(cachePath).mode & 0o777, 0o600);
    const { version, prompts } = JSON.parse(raw);
    assert.equal(version, 2);
    for (const [prefix, expected] of [["o:", "测试同步刷盘"], ["e:", "Synced prompt"], ["pm:", "Synced prompt"]]) {
      const matches = Object.keys(prompts).filter((key) => key.startsWith(prefix));
      assert.equal(matches.length, 1);
      assert.equal(prompts[matches[0]].value, expected);
    }
    assert.ok(raw.includes("Synced prompt"), "disposeSync() must flush dirty cache synchronously without waiting for 400ms debounce");
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("ASAR patcher supports stageOnly+writeBackup and unpatch stageOnly without mutating live ASAR", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "t3tb-stage-"));
  try {
    const asarPath = path.join(tmpDir, "app.asar");
    const origBoot = 'require("./compileCache.cjs");\nrequire("./main.cjs");\n';
    const origPreload = 'const electron = require("electron");\n';
    await buildMinimalAsar(asarPath, {
      "package.json": JSON.stringify({ name: "t3code", version: "0.1.17" }),
      "apps/desktop/dist-electron/boot.cjs": origBoot,
      "apps/desktop/dist-electron/preload.cjs": origPreload,
      "apps/desktop/dist-electron/main.cjs": "console.log('orig');\n",
    });

    const original = await fsp.readFile(asarPath);
    const staged = await patchAsarFile(asarPath, nativeDir, { stageOnly: true, writeBackup: true });
    assert.equal(staged.status, "staged");
    assert.equal(staged.check.installed, true);
    assert.equal(inspectAsarStatus(asarPath).installed, false, "Live ASAR must stay untouched in stageOnly mode");
    assert.equal(fs.existsSync(`${asarPath}.t3tb-orig`), true, "writeBackup must create clean backup");
    assert.equal(fs.existsSync(staged.stagedPath), true);

    assert.deepEqual(await fsp.readFile(asarPath), original);
    assert.deepEqual(await fsp.readFile(staged.backupPath), original);
    const patched = await fsp.readFile(staged.stagedPath);
    await fsp.rename(staged.stagedPath, asarPath);
    assert.equal(inspectAsarStatus(asarPath).installed, true);

    const unStage = await unpatchAsarFile(asarPath, { stageOnly: true });
    assert.equal(unStage.status, "staged");
    assert.equal(unStage.check.installed, false);
    assert.equal(inspectAsarStatus(asarPath).installed, true, "Live ASAR stays untouched during unpatch stageOnly");
    assert.equal(fs.existsSync(unStage.stagedPath), true);
    assert.deepEqual(await fsp.readFile(asarPath), patched);
    assert.deepEqual(await fsp.readFile(staged.backupPath), original);
    assert.equal(inspectAsarStatus(unStage.stagedPath).installed, false);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Windows install.cmd / uninstall.cmd contain zero unquoted parens inside cmd.exe blocks", async () => {
  const packSrc = await fsp.readFile(path.join(rootDir, "scripts", "pack-dist.mjs"), "utf8");
  const extractConst = (name) => {
    const m = packSrc.match(new RegExp(`const ${name} = \`([\\s\\S]*?)\`;`));
    assert.ok(m, `Missing ${name} in pack-dist.mjs`);
    return m[1];
  };

  for (const name of ["INSTALL_CMD", "UNINSTALL_CMD"]) {
    const script = extractConst(name);
    let depth = 0;
    const lines = script.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      // Check unquoted parentheses on echo/rem lines inside blocks (cmd.exe closes `if (...)` prematurely!)
      if (depth > 0 && /^(?:echo|rem)\b/i.test(trimmed)) {
        assert.equal(
          /[()]/.test(trimmed),
          false,
          `${name} line ${i + 1} has unescaped parenthesis inside block: ${trimmed}`,
        );
      }
      // Inside a block, %T3EXE% expands at parse time to a path containing `(Beta)`
      if (depth > 0) {
        assert.equal(
          /%T3EXE%/i.test(trimmed),
          false,
          `${name} line ${i + 1} must use !T3EXE! instead of %T3EXE% inside block`,
        );
      }
      // Track block depth using cmd.exe block openers/closers (outside double quotes)
      let inQuote = false;
      for (let j = 0; j < trimmed.length; j += 1) {
        const ch = trimmed[j];
        if (ch === '"') inQuote = !inQuote;
        if (inQuote) continue;
        // Skip for /L %%i in (1,1,5) do (
        if (ch === "(" && /\bin\s*\($/i.test(trimmed.slice(0, j + 1))) {
          const closeIdx = trimmed.indexOf(")", j + 1);
          if (closeIdx > j) {
            j = closeIdx;
            continue;
          }
        }
        if (ch === "(") depth += 1;
        else if (ch === ")") depth -= 1;
        assert.ok(depth >= 0, `${name} line ${i + 1} has unmatched ')': ${trimmed}`);
      }
    }
    assert.equal(depth, 0, `${name} has unbalanced block parentheses (depth=${depth})`);
  }
});
