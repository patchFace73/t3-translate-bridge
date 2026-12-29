#!/usr/bin/env node
// Zero-dependency native ASAR patcher for official T3 Code (Windows / WSL / macOS / Linux).
// Integrates t3-translate-bridge directly into official T3 Code's resources/app.asar:
// - Hooks apps/desktop/dist-electron/boot.cjs (never touches main.cjs; preserves existing patches!)
// - Hooks apps/desktop/dist-electron/preload.cjs (exposes window.__t3tbBridge IPC)
// - Bundles apps/desktop/dist-electron/t3-translate-bridge/{main-hook.cjs,server.cjs,renderer-bundle.js}
//
// Usage:
//   node scripts/patch-t3code.mjs install [--asar <path>] [--stage-only]
//   node scripts/patch-t3code.mjs uninstall [--asar <path>]
//   node scripts/patch-t3code.mjs status [--asar <path>]

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Critical for running via `ELECTRON_RUN_AS_NODE=1 "T3 Code (Beta).exe" patch-t3code.mjs`:
// disables Electron's virtual ASAR fs interception so app.asar is opened as a regular binary file.
if (typeof process === "object" && process) {
  try {
    process.noAsar = true;
  } catch {
    // Ignore if non-writable
  }
}

const MARKER_START = "// [t3-translate-bridge:start]";
const MARKER_END = "// [t3-translate-bridge:end]";
const BLOCK_SIZE = 4 * 1024 * 1024; // 4 MiB, matching Electron ASAR integrity spec
const BRIDGE_SUBDIR = "apps/desktop/dist-electron/t3-translate-bridge";
const BOOT_REL = "apps/desktop/dist-electron/boot.cjs";
const PRELOAD_REL = "apps/desktop/dist-electron/preload.cjs";

const BOOT_SNIPPET = [
  MARKER_START,
  'try { require("./t3-translate-bridge/main-hook.cjs"); } catch (e) { console.error("[t3-translate-bridge] boot failed:", e); }',
  MARKER_END,
].join("\n");

const PRELOAD_SNIPPET = [
  MARKER_START,
  "(() => {",
  "  try {",
  '    const _e = require("electron");',
  "    if (_e && _e.contextBridge && _e.ipcRenderer) {",
  '      _e.contextBridge.exposeInMainWorld("__t3tbBridge", {',
  '        call: (method, data) => _e.ipcRenderer.invoke("t3tb:rpc", { method, data }),',
  "      });",
  "    }",
  "  } catch {}",
  "})();",
  MARKER_END,
].join("\n");

export function computeAsarIntegrity(buf) {
  const hash = crypto.createHash("sha256").update(buf).digest("hex");
  const blocks = [];
  if (buf.length === 0) {
    blocks.push(hash);
  } else {
    for (let off = 0; off < buf.length; off += BLOCK_SIZE) {
      const slice = buf.subarray(off, Math.min(off + BLOCK_SIZE, buf.length));
      blocks.push(crypto.createHash("sha256").update(slice).digest("hex"));
    }
  }
  return {
    algorithm: "SHA256",
    hash,
    blockSize: BLOCK_SIZE,
    blocks,
  };
}

export function stripMarkedBlock(source) {
  const normalized = String(source ?? "").replace(/\r\n/g, "\n");
  const escapedStart = MARKER_START.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escapedEnd = MARKER_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:\\n?)${escapedStart}[\\s\\S]*?${escapedEnd}(?:\\n?)`, "g");
  return normalized.replace(re, "\n").replace(/\n{3,}/g, "\n\n");
}

export function applyBootPatch(bootSrc) {
  const clean = stripMarkedBlock(bootSrc);
  const mainReqRe = /^(\s*require\(["']\.\/main\.cjs["']\);?)/m;
  if (mainReqRe.test(clean)) {
    return clean.replace(mainReqRe, `${BOOT_SNIPPET}\n$1`);
  }
  return `${BOOT_SNIPPET}\n${clean}`;
}

export function applyPreloadPatch(preloadSrc) {
  const clean = stripMarkedBlock(preloadSrc).trimEnd();
  const smRe = /(\n?\/\/# sourceMappingURL=[^\n]+)\s*$/;
  const m = clean.match(smRe);
  if (m) {
    const body = clean.slice(0, m.index).trimEnd();
    return `${body}\n\n${PRELOAD_SNIPPET}\n${m[1].trimStart()}\n`;
  }
  return `${clean}\n\n${PRELOAD_SNIPPET}\n`;
}

export function readAsar(asarPath) {
  const fd = fs.openSync(asarPath, "r");
  try {
    const pre = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, pre, 0, 16, 0);
    if (bytesRead < 16) throw new Error("ASAR file is too small");
    const u0 = pre.readUInt32LE(0);
    const headerPickleSize = pre.readUInt32LE(4);
    const jsonByteLen = pre.readUInt32LE(12);
    if (u0 !== 4 || headerPickleSize < 8 + jsonByteLen) {
      throw new Error(`Invalid ASAR pickle header (u0=${u0}, pickle=${headerPickleSize}, json=${jsonByteLen})`);
    }
    const headerBuf = Buffer.alloc(jsonByteLen);
    fs.readSync(fd, headerBuf, 0, jsonByteLen, 16);
    const header = JSON.parse(headerBuf.toString("utf8"));
    const dataOffset = 8 + headerPickleSize;
    return { header, dataOffset };
  } finally {
    fs.closeSync(fd);
  }
}

function getHeaderNode(header, relPath) {
  let node = header;
  for (const part of relPath.split("/").filter(Boolean)) {
    if (!node?.files?.[part]) return null;
    node = node.files[part];
  }
  return node;
}

export function readAsarEntryBuffer(asarPath, relPath) {
  const { header, dataOffset } = readAsar(asarPath);
  const node = getHeaderNode(header, relPath);
  if (!node || node.files) return null;
  if (node.unpacked) {
    return fs.readFileSync(path.join(`${asarPath}.unpacked`, relPath));
  }
  const buf = Buffer.alloc(node.size);
  const fd = fs.openSync(asarPath, "r");
  try {
    fs.readSync(fd, buf, 0, node.size, dataOffset + Number(node.offset));
  } finally {
    fs.closeSync(fd);
  }
  return buf;
}

function setHeaderNode(header, relPath, entry) {
  const parts = relPath.split("/").filter(Boolean);
  let cur = header;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const p = parts[i];
    if (!cur.files) cur.files = {};
    if (!cur.files[p]) cur.files[p] = { files: {} };
    cur = cur.files[p];
  }
  if (!cur.files) cur.files = {};
  cur.files[parts[parts.length - 1]] = entry;
}

function deleteHeaderNode(header, relPath) {
  const parts = relPath.split("/").filter(Boolean);
  let cur = header;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (!cur?.files?.[parts[i]]) return false;
    cur = cur.files[parts[i]];
  }
  const leaf = parts[parts.length - 1];
  if (cur?.files && Object.prototype.hasOwnProperty.call(cur.files, leaf)) {
    delete cur.files[leaf];
    return true;
  }
  return false;
}

/**
 * Surgically rewrite an ASAR archive with updated/added/removed files while preserving
 * all untouched files byte-for-byte (including unpacked/executable/integrity metadata).
 */
export async function rewriteAsar(srcAsarPath, destAsarPath, { upsert = {}, remove = [] } = {}) {
  const { header: srcHeader, dataOffset: srcDataOffset } = readAsar(srcAsarPath);
  const newHeader = structuredClone(srcHeader);

  for (const rel of remove) {
    deleteHeaderNode(newHeader, rel);
  }

  const upsertBufs = new Map();
  for (const [rel, content] of Object.entries(upsert)) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");
    upsertBufs.set(rel, buf);
    setHeaderNode(newHeader, rel, {
      size: buf.length,
      offset: "0",
      integrity: computeAsarIntegrity(buf),
    });
  }

  // Walk newHeader in deterministic order, assign new offsets, and collect write plan
  const writePlan = []; // { rel, size, buf? | srcOffset? }
  let nextOffset = 0;

  function planNode(node, prefix = "") {
    if (!node?.files) return;
    for (const key of Object.keys(node.files)) {
      const child = node.files[key];
      const rel = prefix ? `${prefix}/${key}` : key;
      if (child.files) {
        planNode(child, rel);
      } else if (child.unpacked || child.link) {
        // Leave unpacked/link entries untouched without allocating inline ASAR bytes
      } else if (upsertBufs.has(rel)) {
        const buf = upsertBufs.get(rel);
        child.size = buf.length;
        child.offset = String(nextOffset);
        child.integrity = computeAsarIntegrity(buf);
        writePlan.push({ rel, size: buf.length, buf });
        nextOffset += buf.length;
      } else {
        const oldOffset = Number(child.offset);
        child.offset = String(nextOffset);
        writePlan.push({ rel, size: child.size, srcOffset: srcDataOffset + oldOffset });
        nextOffset += child.size;
      }
    }
  }
  planNode(newHeader);

  // Encode Chromium Pickle header
  const jsonBuf = Buffer.from(JSON.stringify(newHeader), "utf8");
  const alignedLen = Math.ceil(jsonBuf.length / 4) * 4;
  const padLen = alignedLen - jsonBuf.length;
  const headerPickleSize = 8 + alignedLen;
  const headerPayloadSize = 4 + alignedLen;

  const prefixBuf = Buffer.alloc(16);
  prefixBuf.writeUInt32LE(4, 0);
  prefixBuf.writeUInt32LE(headerPickleSize, 4);
  prefixBuf.writeUInt32LE(headerPayloadSize, 8);
  prefixBuf.writeUInt32LE(jsonBuf.length, 12);

  const srcFd = await fsp.open(srcAsarPath, "r");
  const dstFd = await fsp.open(destAsarPath, "w");
  try {
    await dstFd.write(prefixBuf);
    await dstFd.write(jsonBuf);
    if (padLen > 0) {
      await dstFd.write(Buffer.alloc(padLen));
    }

    const CHUNK = 1024 * 1024;
    const copyBuf = Buffer.alloc(CHUNK);
    for (const item of writePlan) {
      if (item.buf) {
        if (item.buf.length > 0) {
          await dstFd.write(item.buf);
        }
      } else if (item.size > 0) {
        let remaining = item.size;
        let readPos = item.srcOffset;
        while (remaining > 0) {
          const toRead = Math.min(remaining, CHUNK);
          const { bytesRead } = await srcFd.read(copyBuf, 0, toRead, readPos);
          if (bytesRead <= 0) throw new Error(`Unexpected EOF reading ${item.rel} from ASAR`);
          await dstFd.write(copyBuf, 0, bytesRead);
          remaining -= bytesRead;
          readPos += bytesRead;
        }
      }
    }
  } finally {
    await srcFd.close();
    await dstFd.close();
  }

  return { fileCount: writePlan.length, totalBytes: 16 + alignedLen + nextOffset };
}

export function inspectAsarStatus(asarPath) {
  const { header } = readAsar(asarPath);
  const bootBuf = readAsarEntryBuffer(asarPath, BOOT_REL);
  const preloadBuf = readAsarEntryBuffer(asarPath, PRELOAD_REL);
  const pkgBuf = readAsarEntryBuffer(asarPath, "package.json");
  const pkg = pkgBuf ? JSON.parse(pkgBuf.toString("utf8")) : {};

  const bootPatched = Boolean(bootBuf && bootBuf.toString("utf8").includes(MARKER_START));
  const preloadPatched = Boolean(preloadBuf && preloadBuf.toString("utf8").includes(MARKER_START));
  const hasMainHook = Boolean(getHeaderNode(header, `${BRIDGE_SUBDIR}/main-hook.cjs`));
  const hasServerCjs = Boolean(getHeaderNode(header, `${BRIDGE_SUBDIR}/server.cjs`));
  const hasRenderer = Boolean(getHeaderNode(header, `${BRIDGE_SUBDIR}/renderer-bundle.js`));
  const installed = bootPatched && preloadPatched && hasMainHook && hasServerCjs && hasRenderer;

  return {
    asarPath,
    t3Version: pkg.version || "unknown",
    installed,
    bootPatched,
    preloadPatched,
    hasMainHook,
    hasServerCjs,
    hasRenderer,
  };
}

function resolveNativeAssetDir() {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(scriptDir, "native"),
    path.resolve(scriptDir, "..", "dist", "native"),
  ];
  for (const dir of candidates) {
    if (
      fs.existsSync(path.join(dir, "main-hook.cjs")) &&
      fs.existsSync(path.join(dir, "server.cjs")) &&
      fs.existsSync(path.join(dir, "renderer-bundle.js"))
    ) {
      return dir;
    }
  }
  throw new Error(
    "Native build artifacts not found (main-hook.cjs, server.cjs, renderer-bundle.js). Run `npm run build` first.",
  );
}

async function renameWithRetry(src, dest, attempts = 6, delayMs = 250) {
  let lastErr = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      await fsp.rename(src, dest);
      return;
    } catch (err) {
      lastErr = err;
      if (err?.code !== "EBUSY" && err?.code !== "EPERM" && err?.code !== "EACCES") {
        throw err;
      }
      if (i + 1 < attempts) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }
  throw lastErr;
}

export async function patchAsarFile(
  asarPath,
  nativeDir = resolveNativeAssetDir(),
  { stageOnly = false, writeBackup = false } = {},
) {
  const priorStatus = inspectAsarStatus(asarPath);
  const bootBuf = readAsarEntryBuffer(asarPath, BOOT_REL);
  const preloadBuf = readAsarEntryBuffer(asarPath, PRELOAD_REL);
  if (!bootBuf || !preloadBuf) {
    throw new Error(`Target ASAR does not look like T3 Code (missing ${BOOT_REL} or ${PRELOAD_REL})`);
  }

  const [mainHook, serverCjs, rendererBundle] = await Promise.all([
    fsp.readFile(path.join(nativeDir, "main-hook.cjs")),
    fsp.readFile(path.join(nativeDir, "server.cjs")),
    fsp.readFile(path.join(nativeDir, "renderer-bundle.js")),
  ]);

  const nextBoot = applyBootPatch(bootBuf.toString("utf8"));
  const nextPreload = applyPreloadPatch(preloadBuf.toString("utf8"));

  const stagedPath = `${asarPath}.t3tb-staged`;
  const backupPath = `${asarPath}.t3tb-orig`;

  await rewriteAsar(asarPath, stagedPath, {
    upsert: {
      [BOOT_REL]: nextBoot,
      [PRELOAD_REL]: nextPreload,
      [`${BRIDGE_SUBDIR}/main-hook.cjs`]: mainHook,
      [`${BRIDGE_SUBDIR}/server.cjs`]: serverCjs,
      [`${BRIDGE_SUBDIR}/renderer-bundle.js`]: rendererBundle,
    },
  });

  // Verify the newly built ASAR before touching the live file
  const check = inspectAsarStatus(stagedPath);
  if (!check.installed) {
    await fsp.rm(stagedPath, { force: true });
    throw new Error("Verification of staged ASAR failed");
  }

  if (stageOnly) {
    if (writeBackup && (!priorStatus.installed || !fs.existsSync(backupPath))) {
      await fsp.copyFile(asarPath, backupPath);
    }
    return { status: "staged", stagedPath, ...(writeBackup ? { backupPath } : {}), check };
  }

  // Refresh clean backup whenever patching an unpatched official app.asar (e.g. first install or after T3 auto-update)
  // so app.asar.t3tb-orig always matches the active T3 Code release and never stores an already-patched archive.
  if (!priorStatus.installed || !fs.existsSync(backupPath)) {
    await fsp.copyFile(asarPath, backupPath);
  }

  try {
    await renameWithRetry(stagedPath, asarPath);
    return { status: "installed", asarPath, backupPath, check };
  } catch (err) {
    if (err?.code === "EBUSY" || err?.code === "EPERM" || err?.code === "EACCES") {
      return {
        status: "locked",
        asarPath,
        stagedPath,
        backupPath,
        error: err.message,
        check,
      };
    }
    await fsp.rm(stagedPath, { force: true });
    throw err;
  }
}

export async function unpatchAsarFile(asarPath, { stageOnly = false } = {}) {
  const bootBuf = readAsarEntryBuffer(asarPath, BOOT_REL);
  const preloadBuf = readAsarEntryBuffer(asarPath, PRELOAD_REL);
  if (!bootBuf || !preloadBuf) {
    throw new Error(`Target ASAR does not look like T3 Code (missing ${BOOT_REL} or ${PRELOAD_REL})`);
  }

  const nextBoot = stripMarkedBlock(bootBuf.toString("utf8")).replace(/^\n+/, "");
  const nextPreload = stripMarkedBlock(preloadBuf.toString("utf8")).replace(/^\n+/, "");
  const stagedPath = `${asarPath}.t3tb-unpatch-staged`;

  await rewriteAsar(asarPath, stagedPath, {
    upsert: {
      [BOOT_REL]: nextBoot,
      [PRELOAD_REL]: nextPreload,
    },
    remove: [BRIDGE_SUBDIR],
  });

  const check = inspectAsarStatus(stagedPath);
  if (check.installed || check.bootPatched || check.preloadPatched) {
    await fsp.rm(stagedPath, { force: true });
    throw new Error("Verification of unpatched ASAR failed");
  }

  if (stageOnly) {
    return { status: "staged", stagedPath, check };
  }

  try {
    await renameWithRetry(stagedPath, asarPath);
    return { status: "uninstalled", asarPath, check };
  } catch (err) {
    if (err?.code === "EBUSY" || err?.code === "EPERM" || err?.code === "EACCES") {
      return { status: "locked", asarPath, stagedPath, error: err.message, check };
    }
    await fsp.rm(stagedPath, { force: true });
    throw err;
  }
}

export function detectT3CodeAsarPath() {
  const candidates = [];
  if (process.env.T3CODE_ASAR) candidates.push(process.env.T3CODE_ASAR);

  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    candidates.push(path.join(localAppData, "Programs", "t3code", "resources", "app.asar"));
  } else if (process.platform === "darwin") {
    candidates.push("/Applications/T3 Code (Beta).app/Contents/Resources/app.asar");
    candidates.push("/Applications/T3 Code.app/Contents/Resources/app.asar");
    candidates.push(path.join(os.homedir(), "Applications", "T3 Code (Beta).app", "Contents", "Resources", "app.asar"));
  } else {
    // WSL2 -> Windows host install
    if (fs.existsSync("/mnt/c/Users")) {
      try {
        for (const userDir of fs.readdirSync("/mnt/c/Users")) {
          const p = path.join("/mnt/c/Users", userDir, "AppData", "Local", "Programs", "t3code", "resources", "app.asar");
          candidates.push(p);
        }
      } catch {
        // Ignore
      }
    }
    // Native Linux installs
    candidates.push("/opt/T3 Code (Beta)/resources/app.asar");
    candidates.push("/opt/t3code/resources/app.asar");
  }

  for (const cand of candidates) {
    if (cand && fs.existsSync(cand)) return cand;
  }
  return null;
}

function parseCliArgs(argv) {
  const cmd = argv[0] || "status";
  let asarPath = null;
  let stageOnly = false;
  let writeBackup = false;
  for (let i = 1; i < argv.length; i += 1) {
    if (argv[i] === "--asar" && argv[i + 1]) {
      asarPath = argv[++i];
    } else if (argv[i] === "--stage-only") {
      stageOnly = true;
    } else if (argv[i] === "--backup") {
      writeBackup = true;
    }
  }
  return { cmd, asarPath, stageOnly, writeBackup };
}

async function main() {
  const { cmd, asarPath: explicitAsar, stageOnly, writeBackup } = parseCliArgs(process.argv.slice(2));
  const asarPath = explicitAsar ? path.resolve(explicitAsar) : detectT3CodeAsarPath();
  if (!asarPath || !fs.existsSync(asarPath)) {
    console.error("Could not locate T3 Code resources/app.asar. Pass --asar <path> explicitly.");
    process.exit(1);
  }

  if (cmd === "status") {
    const info = inspectAsarStatus(asarPath);
    console.log(JSON.stringify(info, null, 2));
    return;
  }

  if (cmd === "install") {
    const res = await patchAsarFile(asarPath, resolveNativeAssetDir(), { stageOnly, writeBackup });
    console.log(JSON.stringify(res, null, 2));
    if (res.status === "locked") {
      console.error(
        "\nT3 Code is currently running and locking app.asar. Close T3 Code completely, then rename app.asar.t3tb-staged -> app.asar or re-run install.",
      );
      process.exitCode = 2;
    }
    return;
  }

  if (cmd === "uninstall") {
    const res = await unpatchAsarFile(asarPath, { stageOnly });
    console.log(JSON.stringify(res, null, 2));
    if (res.status === "locked") {
      console.error("\nT3 Code is currently running and locking app.asar. Close T3 Code completely and re-run uninstall.");
      process.exitCode = 2;
    }
    return;
  }

  console.error(`Unknown command: ${cmd}. Use install | uninstall | status.`);
  process.exit(1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
}
