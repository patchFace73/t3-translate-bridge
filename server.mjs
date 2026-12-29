// AUTO-GENERATED single-file ESM backend for t3-translate-bridge.
// Built from src/core.js + src/omp.mjs + src/provider-store.mjs + src/server-impl.mjs via scripts/sync-core.mjs.

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fsSync from "node:fs";

// --- begin src/core.js ---
// Shared pure utilities for t3-translate-bridge (web & server).
// Loaded first inside `function (host) { "use strict"; ... }` for web entries
// and synced into server.mjs by scripts/sync-core.mjs.
// Do NOT use ES module import/export syntax in this file.

const T3TB_MODES = Object.freeze(["bilingual", "only", "off"]);
const T3TB_ORDERS = Object.freeze(["original-first", "translation-first"]);
const T3TB_DRIVER_SCOPES = Object.freeze(["claude", "all", "custom"]);
const T3TB_SEND_STRATEGIES = Object.freeze(["auto", "rewrite", "agent-send"]);
const T3TB_TRANSPORT_MODES = Object.freeze(["auto", "ipc", "server", "http"]);
const T3TB_DEFAULT_BRIDGE_URL = "http://127.0.0.1:18923";
const T3TB_CLIENT_HEADER = "X-T3TB-Client";
const T3TB_KNOWN_DRIVERS = Object.freeze([
  "claude",
  "codex",
  "antigravity",
  "pi",
  "opencode",
  "cursor",
  "grok",
]);

const DEFAULT_SETTINGS = Object.freeze({
  mode: "bilingual",
  order: "original-first",
  targetLang: "Simplified Chinese",
  translatePrompt: true,
  translateReply: true,
  driverScope: "claude",
  enabledDrivers: ["claude"],
  providerId: "",
  modelId: "",
  fallbackProviderId: "",
  fallbackModelId: "",
  ompAgentDir: "",
  transportMode: "auto",
  bridgeUrl: T3TB_DEFAULT_BRIDGE_URL,
  disableThinking: true,
  skipThoughtBubbles: true,
  showComposerBar: true,
  sendStrategy: "auto",
  extraBodyJson: "",
});

function createCodedError(Ctor, code, message, extra = null) {
  const err = new Ctor(message);
  err.code = code;
  if (extra && typeof extra === "object") {
    Object.assign(err, extra);
  }
  return err;
}

function normalizeString(value, fallback = "") {
  return typeof value === "string" ? value.trim() : fallback;
}

function normalizeDriverName(raw) {
  const d = normalizeString(raw).toLowerCase();
  if (!d) return "";
  if (d === "claudeagent" || d === "claude-agent" || d === "claude_agent" || d === "claude-code" || d === "claude_code") {
    return "claude";
  }
  if (d === "codexagent" || d === "codex-agent" || d === "codex_agent") {
    return "codex";
  }
  if (d === "antigravityagent" || d === "antigravity-agent") {
    return "antigravity";
  }
  return d;
}

function normalizeDrivers(raw) {
  if (!Array.isArray(raw)) return ["claude"];
  const cleaned = [];
  for (const item of raw) {
    const d = normalizeDriverName(item);
    if (d && !cleaned.includes(d)) cleaned.push(d);
  }
  return cleaned.length > 0 ? cleaned : ["claude"];
}

function normalizeSettings(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const mode = T3TB_MODES.includes(src.mode) ? src.mode : DEFAULT_SETTINGS.mode;
  const order = T3TB_ORDERS.includes(src.order) ? src.order : DEFAULT_SETTINGS.order;
  const driverScope = T3TB_DRIVER_SCOPES.includes(src.driverScope)
    ? src.driverScope
    : DEFAULT_SETTINGS.driverScope;
  const sendStrategy = T3TB_SEND_STRATEGIES.includes(src.sendStrategy)
    ? src.sendStrategy
    : DEFAULT_SETTINGS.sendStrategy;
  const transportMode = T3TB_TRANSPORT_MODES.includes(src.transportMode)
    ? src.transportMode
    : DEFAULT_SETTINGS.transportMode;
  return {
    mode,
    order,
    targetLang: normalizeString(src.targetLang) || DEFAULT_SETTINGS.targetLang,
    translatePrompt:
      typeof src.translatePrompt === "boolean"
        ? src.translatePrompt
        : DEFAULT_SETTINGS.translatePrompt,
    translateReply:
      typeof src.translateReply === "boolean"
        ? src.translateReply
        : DEFAULT_SETTINGS.translateReply,
    driverScope,
    enabledDrivers: normalizeDrivers(src.enabledDrivers),
    providerId: normalizeString(src.providerId),
    modelId: normalizeString(src.modelId),
    fallbackProviderId: normalizeString(src.fallbackProviderId),
    fallbackModelId: normalizeString(src.fallbackModelId),
    ompAgentDir: normalizeString(src.ompAgentDir),
    transportMode,
    bridgeUrl: (normalizeString(src.bridgeUrl) || DEFAULT_SETTINGS.bridgeUrl).replace(/\/+$/, ""),
    disableThinking:
      typeof src.disableThinking === "boolean"
        ? src.disableThinking
        : DEFAULT_SETTINGS.disableThinking,
    skipThoughtBubbles:
      typeof src.skipThoughtBubbles === "boolean"
        ? src.skipThoughtBubbles
        : DEFAULT_SETTINGS.skipThoughtBubbles,
    showComposerBar:
      typeof src.showComposerBar === "boolean"
        ? src.showComposerBar
        : DEFAULT_SETTINGS.showComposerBar,
    sendStrategy,
    extraBodyJson: typeof src.extraBodyJson === "string" ? src.extraBodyJson.trim() : "",
  };
}

/**
 * Parse T3 Code's `threadKey` (format `${environmentId}:${threadId}` from ownerWindow `gyt`).
 */
function parseThreadKey(threadKey, knownEnvironmentId = null) {
  const key = normalizeString(threadKey);
  if (!key) return { environmentId: normalizeString(knownEnvironmentId) || null, threadId: null };
  const env = normalizeString(knownEnvironmentId);
  if (env && key.startsWith(`${env}:`) && key.length > env.length + 1) {
    return { environmentId: env, threadId: key.slice(env.length + 1) };
  }
  const idx = key.indexOf(":");
  if (idx > 0 && idx < key.length - 1) {
    return { environmentId: key.slice(0, idx), threadId: key.slice(idx + 1) };
  }
  return { environmentId: env || null, threadId: null };
}

function isDriverEnabled(driver, settings) {
  const s = normalizeSettings(settings);
  if (s.mode === "off") return false;
  if (s.driverScope === "all") return true;
  const normalized = normalizeDriverName(driver);
  if (!normalized) return false;
  if (s.driverScope === "claude") return normalized === "claude";
  return s.enabledDrivers.includes(normalized);
}

function resolveEffectiveModelSelection(settings, catalog) {
  const s = normalizeSettings(settings);
  if (!catalog || !Array.isArray(catalog.providers)) {
    return {
      providerId: s.providerId,
      modelId: s.providerId ? s.modelId : "",
      isAutoUnresolved: !s.providerId,
    };
  }
  const providers = catalog.providers;
  if (providers.length === 0) {
    return { providerId: "", modelId: "", isAutoUnresolved: false };
  }
  if (s.providerId) {
    const prov = providers.find((p) => p && p.id === s.providerId);
    if (prov && Array.isArray(prov.models) && prov.models.length > 0) {
      const validModel =
        s.modelId && prov.models.some((m) => m && m.id === s.modelId)
          ? s.modelId
          : prov.models[0].id;
      return { providerId: prov.id, modelId: validModel, isAutoUnresolved: false };
    }
  }
  const def = catalog.defaultSelection;
  if (def?.providerId) {
    const defProv = providers.find((p) => p && p.id === def.providerId);
    if (defProv && Array.isArray(defProv.models) && defProv.models.length > 0) {
      const defModel =
        def.modelId && defProv.models.some((m) => m && m.id === def.modelId)
          ? def.modelId
          : defProv.models[0].id;
      return { providerId: defProv.id, modelId: defModel, isAutoUnresolved: false };
    }
  }
  const firstWithModels = providers.find((p) => p && Array.isArray(p.models) && p.models.length > 0);
  if (firstWithModels) {
    return {
      providerId: firstWithModels.id,
      modelId: firstWithModels.models[0].id,
      isAutoUnresolved: false,
    };
  }
  return { providerId: "", modelId: "", isAutoUnresolved: false };
}

function parseExtraBodyJson(raw) {
  const trimmed = normalizeString(raw);
  if (!trimmed) return {};
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (cause) {
    throw createCodedError(
      SyntaxError,
      "ERR_INVALID_EXTRA_BODY",
      "extraBodyJson must be a valid JSON object.",
      { cause },
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw createCodedError(
      TypeError,
      "ERR_INVALID_EXTRA_BODY",
      "extraBodyJson must be a JSON object.",
    );
  }
  return parsed;
}

// cyrb53: stable short id for a text (matches xiaobaaaa/translate-bridge)
function hashText(value) {
  const str = String(value ?? "");
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

const LATIN_WORDS_RE = /\p{Script=Latin}{2,}/gu;
const NON_LATIN_LETTERS_RE = /(?!\p{Script=Latin})\p{L}/gu;
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const ENGLISH_STOPWORDS = new Set(
  (
    "the a an and or of to in on for with is are was were be been it its this that these those you your we our " +
    "i my me as at by from not no can will would should do does did has have had if so but then than there here " +
    "which what when where how all any some into about out up now just also only more most each both"
  ).split(" "),
);

/**
 * Match a CommonMark §4.5 opening code fence (` ``` ` or ` ~~~ `).
 * Backtick fence info strings cannot contain backticks, so single-line inline spans
 * like ```` ```foo``` ```` are NOT mistaken for unclosed multiline code blocks.
 */
function matchOpeningCodeFence(line) {
  const m = String(line ?? "").match(/^\s*(`{3,}|~{3,})(.*)$/);
  if (!m) return null;
  const marker = m[1];
  const info = m[2] || "";
  if (marker[0] === "`" && info.includes("`")) return null;
  if (marker[0] === "~" && info.includes(marker)) return null;
  return { char: marker[0], len: marker.length, info };
}

function isClosingCodeFence(line, fenceChar, fenceLen) {
  const m = String(line ?? "").match(/^\s*(`{3,}|~{3,})\s*$/);
  return Boolean(m && m[1][0] === fenceChar && m[1].length >= fenceLen);
}

/**
 * Split markdown into semantic blocks on blank lines while keeping fenced code blocks intact.
 * Properly tracks fence char and fence length (e.g. 4-backtick outer fence wrapping 3-backtick inner fence).
 */
function splitBlocks(value) {
  const blocks = [];
  let lines = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  const flush = (isCode) => {
    if (lines.length > 0) {
      blocks.push({ text: lines.join("\n"), isCode });
      lines = [];
    }
  };

  for (const line of String(value ?? "").replace(/\r\n/g, "\n").split("\n")) {
    if (!inFence) {
      const openFence = matchOpeningCodeFence(line);
      if (openFence) {
        flush(false);
        inFence = true;
        fenceChar = openFence.char;
        fenceLen = openFence.len;
        lines.push(line);
      } else if (line.trim() === "") {
        flush(false);
      } else {
        lines.push(line);
      }
    } else if (isClosingCodeFence(line, fenceChar, fenceLen)) {
      lines.push(line);
      flush(true);
      inFence = false;
      fenceChar = "";
      fenceLen = 0;
    } else {
      lines.push(line);
    }
  }
  flush(inFence);
  return blocks;
}

/**
 * Return true if the text currently ends inside an unclosed fenced code block (``` or ~~~).
 * Used by composer keydown handling so pressing Enter inside a code block inserts a newline.
 */
function hasUnclosedCodeFence(value) {
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  for (const line of String(value ?? "").replace(/\r\n/g, "\n").split("\n")) {
    if (!inFence) {
      const openFence = matchOpeningCodeFence(line);
      if (openFence) {
        inFence = true;
        fenceChar = openFence.char;
        fenceLen = openFence.len;
      }
    } else if (isClosingCodeFence(line, fenceChar, fenceLen)) {
      inFence = false;
      fenceChar = "";
      fenceLen = 0;
    }
  }
  return inFence;
}

/**
 * Extract a JSON object from an LLM response that may include markdown fences or leading/trailing prose.
 * Scans fenced blocks first, then performs a string-aware balanced `{...}` scan so prose braces like `{id}` do not break parsing.
 */
function extractJsonObject(raw) {
  const str = String(raw ?? "").trim();
  const tryParseObj = (candidate) => {
    try {
      const parsed = JSON.parse(candidate);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };

  const direct = tryParseObj(str);
  if (direct) return direct;

  // Check fenced ```json ... ``` blocks anywhere inside the response
  for (const m of str.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const inside = tryParseObj(m[1].trim());
    if (inside) return inside;
  }

  // String-aware balanced `{...}` extraction
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        const parsed = tryParseObj(str.slice(start, i + 1));
        if (parsed) return parsed;
        start = -1;
      }
    }
  }

  throw new SyntaxError("No valid JSON object found in translation response");
}

/**
 * Strip fenced code blocks (using exact fence state machine) and inline code spans.
 */
function stripCode(value) {
  const proseParts = splitBlocks(value)
    .filter((b) => !b.isCode)
    .map((b) => b.text);
  return proseParts.join("\n\n").replace(/`[^`\n]*`/g, "");
}

function stripUrlsAndPaths(value) {
  return String(value ?? "")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/(?:^|\s)@[\p{L}\p{N}_./\\:-]+/gu, " ")
    .replace(/(?:^|\s)(?:[A-Za-z]:\\|\/|~\/|\.\.?\/)[\p{L}\p{N}_./\\:-]+/gu, " ");
}

/**
 * Normalize either Markdown source or rendered DOM text into a comparable plain-text fingerprint.
 */
function normalizeForMatch(value) {
  return String(value ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+\.\s+)/gm, "")
    .replace(/```[^\n]*\n?/g, " ")
    .replace(/~~~[^\n]*\n?/g, " ")
    .replace(/[`*_~|]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

function normalizeWhitespace(value) {
  return String(value ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

/**
 * Determine whether prose (excluding code blocks, inline code, URLs, and paths) is mostly English.
 * Returns:
 * - `true`: mostly English prose
 * - `false`: mostly non-English prose (e.g. Chinese / Japanese / Korean)
 * - `undefined`: no translatable prose (only code / symbols / numbers)
 */
function isMostlyEnglish(value) {
  const prose = stripUrlsAndPaths(stripCode(value));
  const words = prose.match(LATIN_WORDS_RE) ?? [];
  const nonLatin = prose.match(NON_LATIN_LETTERS_RE)?.length ?? 0;
  if (words.length === 0 && nonLatin === 0) return undefined;
  if (nonLatin >= words.length) return false;
  // Mixed Chinese + English technical identifiers: e.g. "帮我修复 getUserProfile 的 bug"
  if (CJK_RE.test(prose) && nonLatin >= 3) {
    const common = words.filter((w) => ENGLISH_STOPWORDS.has(w.toLowerCase())).length;
    if (common < 2 || nonLatin * 2 >= words.length) return false;
  }
  if (words.length < 6) return true;
  const common = words.filter((word) => ENGLISH_STOPWORDS.has(word.toLowerCase())).length;
  return common / words.length >= 0.15;
}

function isPureSlashCommand(value) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed.startsWith("/")) return false;
  if (trimmed.includes("\n")) return false;
  const rest = trimmed.replace(/^\/[\w:-]+\s*/, "");
  return !rest || isMostlyEnglish(rest) !== false;
}

function shouldTranslatePrompt(value, settings) {
  const s = normalizeSettings(settings);
  if (s.mode === "off" || !s.translatePrompt) return false;
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return false;
  if (isPureSlashCommand(trimmed)) return false;
  return isMostlyEnglish(trimmed) === false;
}

function shouldTranslateReply(value, settings) {
  const s = normalizeSettings(settings);
  if (s.mode === "off" || !s.translateReply) return false;
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return false;
  return isMostlyEnglish(trimmed) === true;
}

function needsTranslation(block) {
  if (!block || block.isCode) return false;
  return /\p{L}/u.test(stripCode(block.text));
}

function untranslatedBlock(source, out) {
  return String(out ?? "").trim() === String(source ?? "").trim() && isMostlyEnglish(source) !== undefined;
}

function quoteMarkdown(value) {
  return String(value ?? "")
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
}

function formatPair(original, translation, mode, order, originalIsEnglish, join) {
  if (mode === "only") return originalIsEnglish ? translation : original;
  return order === "original-first" ? join(original, translation) : join(translation, original);
}

function layoutReply(source, translation, mode, order, sourceIsEnglish = true) {
  if (!translation || typeof translation !== "object") return source;
  if (typeof translation.whole === "string") {
    return formatPair(
      source,
      translation.whole,
      mode,
      order,
      sourceIsEnglish,
      (a, b) => `${a}\n\n---\n\n${b}`,
    );
  }
  const translated = Array.isArray(translation.blocks) ? translation.blocks : [];
  let index = 0;
  return splitBlocks(source)
    .map((block) => {
      if (!needsTranslation(block)) return block.text;
      const other = translated[index++] ?? block.text;
      return formatPair(
        block.text,
        other,
        mode,
        order,
        sourceIsEnglish,
        (a, b) => `${a}\n\n${quoteMarkdown(b)}`,
      );
    })
    .join("\n\n");
}

function buildTranslatedOnlyMarkdown(source, translation) {
  if (!translation || typeof translation !== "object") return source;
  if (typeof translation.whole === "string") return translation.whole;
  const translated = Array.isArray(translation.blocks) ? translation.blocks : [];
  let index = 0;
  return splitBlocks(source)
    .map((block) => {
      if (!needsTranslation(block)) return block.text;
      return translated[index++] ?? block.text;
    })
    .join("\n\n");
}

/**
 * Partition an array of prose blocks into size-bounded batches to prevent output truncation & timeouts.
 */
function batchBlocks(blocks, { maxBlocks = 10, maxChars = 3500 } = {}) {
  const batches = [];
  let cur = [];
  let curChars = 0;
  for (const b of blocks) {
    const len = String(b ?? "").length;
    if (cur.length > 0 && (cur.length >= maxBlocks || curChars + len > maxChars)) {
      batches.push(cur);
      cur = [];
      curChars = 0;
    }
    cur.push(b);
    curChars += len;
  }
  if (cur.length > 0) batches.push(cur);
  return batches;
}

function toEnglishPrompt(language) {
  const srcLang = normalizeString(language) || DEFAULT_SETTINGS.targetLang;
  return [
    "You translate a message that a user wrote to an AI coding assistant into clear, idiomatic English.",
    `The message is most likely in ${srcLang}.`,
    "Preserve all fenced code blocks, inline code, @file mentions, [[T3_REF_N]] placeholder tokens, file paths, shell commands, slash commands, URLs, identifiers, numbers, and markdown formatting exactly as written.",
    "Translate faithfully and concisely; do not answer, explain, or add commentary.",
    "If the message is already in English, return it unchanged. Output only the translated prompt.",
  ].join(" ");
}

function blocksPrompt(target) {
  const tgt = normalizeString(target) || DEFAULT_SETTINGS.targetLang;
  return [
    `You translate markdown blocks from an AI coding assistant's reply into natural ${tgt}.`,
    "The user message is a JSON array of strings, one markdown block each.",
    'Reply with a JSON object {"blocks": [...]} holding exactly as many strings, in the same order, each the translation of the block at the same index.',
    "Keep each block's markdown structure (headings, lists, tables, links, bold/italic). Leave inline code, file paths, shell commands, URLs, identifiers, and numbers unchanged.",
    "Use standard software engineering terminology. Output only valid JSON.",
  ].join(" ");
}

function wholePrompt(target) {
  const tgt = normalizeString(target) || DEFAULT_SETTINGS.targetLang;
  return [
    `You translate a reply from an AI coding assistant into natural ${tgt}.`,
    "Keep the markdown structure intact. Leave fenced code blocks, inline code, file paths, shell commands, URLs, identifiers, and numbers unchanged.",
    "Use standard software engineering terminology. Output only the translation.",
  ].join(" ");
}

function replyCacheKey(target, source, providerId = "", modelId = "") {
  return hashText(
    `reply:${normalizeString(providerId)}/${normalizeString(modelId)}:${normalizeString(target)}:${String(source ?? "").trim()}`,
  );
}

function promptCacheKey(language, source, providerId = "", modelId = "") {
  return hashText(
    `prompt:${normalizeString(providerId)}/${normalizeString(modelId)}:${normalizeString(language)}:${String(source ?? "").trim()}`,
  );
}

// Security: block link-local / cloud metadata / unspecified hosts to prevent SSRF
function isBlockedAddressHost(hostname) {
  const h = String(hostname || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/%.*$/, "");
  if (!h) return true;
  if (
    h === "::" ||
    h === "100.100.100.200" ||
    h === "metadata" ||
    h === "metadata.google.internal" ||
    h === "metadata.goog" ||
    h === "fd00:ec2::254" ||
    /^0(?:\.\d{1,3}){3}$/.test(h) ||
    /^64:ff9b(?::1)?::(?:[0-9a-f]{1,4})?$/.test(h)
  ) {
    return true;
  }
  if (/^169\.254\./.test(h)) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(h)) return true;
  const v4Dotted = h.match(
    /^(?:::ffff:(?:0:)?|(?:0+:){5}ffff:|(?:0+:){4}ffff:0:|64:ff9b(?::1)?::|::)(\d{1,3}(?:\.\d{1,3}){3})$/,
  );
  if (v4Dotted) return isBlockedAddressHost(v4Dotted[1]);
  const v4Hex = h.match(
    /^(?:::ffff:(?:0:)?|(?:0+:){5}ffff:|(?:0+:){4}ffff:0:|64:ff9b(?::1)?::|::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/,
  );
  if (v4Hex) {
    const hi = parseInt(v4Hex[1], 16);
    const lo = parseInt(v4Hex[2], 16);
    return isBlockedAddressHost(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
  }
  return false;
}

function assertHttpUrl(rawUrl, label = "baseUrl") {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw createCodedError(TypeError, "ERR_INVALID_ARG_VALUE", `${label} is required.`);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch (cause) {
    throw createCodedError(TypeError, "ERR_INVALID_URL", `${label} is not a valid URL.`, { cause });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw createCodedError(RangeError, "ERR_INVALID_URL_SCHEME", `${label} must use http or https.`);
  }
  if (parsed.username || parsed.password) {
    throw createCodedError(
      RangeError,
      "ERR_URL_CREDENTIALS_FORBIDDEN",
      `${label} must not contain embedded credentials.`,
    );
  }
  if (isBlockedAddressHost(parsed.hostname)) {
    throw createCodedError(
      RangeError,
      "ERR_BLOCKED_HOST",
      `${label} points to a blocked host (${parsed.hostname}).`,
    );
  }
  return parsed.toString().replace(/\/+$/, "");
}
// --- end src/core.js ---

// --- begin src/omp.mjs ---
// OMP (oh-my-pi) provider discovery & YAML/.env parser.
// Zero external dependencies; designed to be inlined into single-file server.mjs.


function unquoteYamlScalar(raw) {
  const s = raw.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    const quote = s[0];
    const inner = s.slice(1, -1);
    if (quote === "'") return inner.replace(/''/g, "'");
    return inner
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
  return s;
}

function stripYamlComment(line) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inDouble) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseFlowObject(raw) {
  const inner = raw.slice(1, -1).trim();
  if (!inner) return {};
  const parts = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === "[") bracketDepth += 1;
      else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
      else if (ch === "{") braceDepth += 1;
      else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
      else if (ch === "," && bracketDepth === 0 && braceDepth === 0) {
        parts.push(cur);
        cur = "";
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim() !== "") parts.push(cur);
  const obj = {};
  for (const part of parts) {
    const kv = splitKeyValue(part.trim());
    if (!kv) return null;
    obj[kv.key] = parseYamlScalar(kv.val);
  }
  return obj;
}

function parseYamlScalar(raw) {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "null" || trimmed === "~") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    const items = [];
    let cur = "";
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (ch === "'" && !inDouble) inSingle = !inSingle;
      else if (ch === '"' && !inSingle) inDouble = !inDouble;
      if (ch === "," && !inSingle && !inDouble) {
        items.push(parseYamlScalar(cur));
        cur = "";
      } else {
        cur += ch;
      }
    }
    if (cur.trim() !== "") items.push(parseYamlScalar(cur));
    return items;
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return parseFlowObject(trimmed) ?? unquoteYamlScalar(trimmed);
    }
  }
  return unquoteYamlScalar(trimmed);
}

function splitKeyValue(content) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === ":" && !inSingle && !inDouble) {
      const next = content[i + 1];
      if (next === undefined || next === " " || next === "\t") {
        const key = unquoteYamlScalar(content.slice(0, i));
        const val = content.slice(i + 1).trim();
        return { key, val };
      }
    }
  }
  return null;
}

/**
 * Lightweight zero-dependency YAML subset parser tailored for OMP's models.yml & config.yml.
 * Supports nested mappings, lists of scalars/objects (any indentation width), inline arrays,
 * multiline block scalars (| / >), quoted strings, booleans, and numbers.
 */
export function parseSimpleYaml(text) {
  const rawLines = String(text ?? "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
  const lines = [];
  for (const rawLine of rawLines) {
    if (!rawLine.trim()) {
      lines.push({ indent: 0, text: "", isBlank: true });
      continue;
    }
    const cleaned = stripYamlComment(rawLine).replace(/\s+$/, "");
    if (!cleaned.trim()) continue; // Comment-only line
    const indent = cleaned.match(/^ */)[0].length;
    lines.push({ indent, text: cleaned.slice(indent), isBlank: false });
  }

  let pos = 0;

  function skipBlanks() {
    while (pos < lines.length && lines[pos].isBlank) pos += 1;
  }

  function isBlockScalarHeader(val) {
    return /^[|>][+-]?\d*$/.test(val);
  }

  function consumeBlockScalar(parentIndent, header) {
    const folded = header.startsWith(">");
    const collected = [];
    let blockIndent = null;
    while (pos < lines.length) {
      const l = lines[pos];
      if (l.isBlank) {
        collected.push("");
        pos += 1;
        continue;
      }
      if (l.indent <= parentIndent) break;
      if (blockIndent === null) blockIndent = l.indent;
      const relIndent = Math.max(0, l.indent - blockIndent);
      collected.push(" ".repeat(relIndent) + l.text);
      pos += 1;
    }
    while (collected.length > 0 && collected[collected.length - 1] === "") {
      collected.pop();
    }
    if (!folded) return collected.join("\n");
    // Folded scalar (>): single newlines become spaces, blank lines become paragraph breaks
    const out = [];
    for (let i = 0; i < collected.length; i += 1) {
      if (collected[i] === "") {
        out.push("\n\n");
      } else {
        if (out.length > 0 && out[out.length - 1] !== "\n\n") out.push(" ");
        out.push(collected[i]);
      }
    }
    return out.join("");
  }

  function parseValue(val, parentIndent) {
    if (val === "") {
      skipBlanks();
      return pos < lines.length && lines[pos].indent > parentIndent ? parseBlock(lines[pos].indent) : null;
    }
    if (isBlockScalarHeader(val)) {
      return consumeBlockScalar(parentIndent, val);
    }
    return parseYamlScalar(val);
  }

  function parseBlock(minIndent) {
    skipBlanks();
    if (pos >= lines.length || lines[pos].indent < minIndent) return null;
    if (lines[pos].text.startsWith("- ") || lines[pos].text === "-") {
      return parseList(lines[pos].indent);
    }
    return parseMap(lines[pos].indent);
  }

  function parseList(listIndent) {
    const out = [];
    while (true) {
      skipBlanks();
      if (pos >= lines.length || lines[pos].indent !== listIndent) break;
      const line = lines[pos];
      if (!(line.text === "-" || line.text.startsWith("- "))) break;
      const dashSpaces = line.text === "-" ? 1 : line.text.match(/^-\s+/)[0].length;
      const rest = line.text.slice(dashSpaces).trim();
      pos += 1;
      if (!rest) {
        skipBlanks();
        out.push(pos < lines.length && lines[pos].indent > listIndent ? parseBlock(lines[pos].indent) : null);
        continue;
      }
      const kv = splitKeyValue(rest);
      if (kv) {
        const obj = {};
        const keyIndent = listIndent + dashSpaces;
        obj[kv.key] = parseValue(kv.val, keyIndent);
        skipBlanks();
        const expectedSubIndent =
          pos < lines.length && lines[pos].indent > listIndent ? lines[pos].indent : keyIndent;
        while (true) {
          skipBlanks();
          if (pos >= lines.length || lines[pos].indent !== expectedSubIndent || lines[pos].indent <= listIndent) break;
          const subLine = lines[pos];
          if (subLine.text === "-" || subLine.text.startsWith("- ")) break;
          const subKv = splitKeyValue(subLine.text);
          if (!subKv) break;
          pos += 1;
          obj[subKv.key] = parseValue(subKv.val, subLine.indent);
        }
        out.push(obj);
      } else {
        out.push(parseYamlScalar(rest));
      }
    }
    return out;
  }

  function parseMap(mapIndent) {
    const out = {};
    while (true) {
      skipBlanks();
      if (pos >= lines.length || lines[pos].indent !== mapIndent) break;
      const line = lines[pos];
      if (line.text.startsWith("- ") || line.text === "-") break;
      const kv = splitKeyValue(line.text);
      if (!kv) {
        pos += 1;
        continue;
      }
      pos += 1;
      out[kv.key] = parseValue(kv.val, mapIndent);
    }
    return out;
  }

  const root = parseBlock(0);
  return root && typeof root === "object" ? root : {};
}

export function parseDotEnv(text) {
  const env = {};
  for (const rawLine of String(text ?? "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const stripped = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eq = stripped.indexOf("=");
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = stripped.slice(eq + 1).trim();
    if (
      val.length >= 2 &&
      ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
    ) {
      val = unquoteYamlScalar(val);
    } else {
      const hashIdx = val.indexOf(" #");
      if (hashIdx >= 0) val = val.slice(0, hashIdx).trim();
    }
    env[key] = val;
  }
  return env;
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function execFileText(cmd, args, timeoutMs = 3000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
      if (err) return resolve("");
      resolve(String(stdout ?? "").trim());
    });
  });
}

let cachedWinWslAgentDir = null;

async function probeWindowsWslOmpDir(forceRefresh = false) {
  if (process.platform !== "win32") return null;
  if (!forceRefresh && cachedWinWslAgentDir) return cachedWinWslAgentDir;
  const wslWinPath = await execFileText(
    "wsl.exe",
    [
      "-e",
      "sh",
      "-c",
      'if [ -f "$HOME/.omp/agent/models.yml" ]; then wslpath -w "$HOME/.omp/agent"; fi',
    ],
    6000,
  );
  if (wslWinPath) {
    cachedWinWslAgentDir = wslWinPath;
    return cachedWinWslAgentDir;
  }
  return null;
}

function expandHomePath(p) {
  const trimmed = typeof p === "string" ? p.trim() : "";
  if (!trimmed) return "";
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export async function resolveOmpAgentDir({ explicitDir = "", env = process.env, forceRefresh = false } = {}) {
  const trimmedExplicit = expandHomePath(explicitDir);
  // When user explicitly specifies a custom OMP dir, respect it directly without probing WSL/home
  if (trimmedExplicit) {
    return { dir: trimmedExplicit, source: "custom" };
  }

  const candidates = [];
  if (env?.OMP_AGENT_DIR) {
    candidates.push({ dir: expandHomePath(env.OMP_AGENT_DIR), source: "env:OMP_AGENT_DIR" });
  }
  if (env?.PI_CODING_AGENT_DIR) {
    candidates.push({ dir: expandHomePath(env.PI_CODING_AGENT_DIR), source: "env:PI_CODING_AGENT_DIR" });
  }
  candidates.push({ dir: path.join(os.homedir(), ".omp", "agent"), source: "home" });

  for (const cand of candidates) {
    if (await fileExists(path.join(cand.dir, "models.yml"))) {
      return cand;
    }
  }

  // Fallback for Windows T3 Desktop reading WSL2 ~/.omp/agent
  const wslDir = await probeWindowsWslOmpDir(forceRefresh);
  if (wslDir && (await fileExists(path.join(wslDir, "models.yml")))) {
    return { dir: wslDir, source: "wsl" };
  }

  // Return first existing directory even if models.yml is absent
  for (const cand of candidates) {
    if (await fileExists(cand.dir)) {
      return cand;
    }
  }
  return candidates[candidates.length - 1];
}

export function resolveProviderApiKey(providerCfg, dotEnv = {}, procEnv = process.env) {
  const auth = String(providerCfg?.auth || "").trim().toLowerCase();
  const raw = typeof providerCfg?.apiKey === "string" ? providerCfg.apiKey.trim() : "";
  if (auth === "none") {
    return { apiKey: "", hasApiKey: true, source: "auth:none", missingEnv: null };
  }
  if (!raw) {
    const url = String(providerCfg?.baseUrl || "");
    if (/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(url)) {
      return { apiKey: "local", hasApiKey: true, source: "local-no-key", missingEnv: null };
    }
    return { apiKey: "", hasApiKey: false, source: "missing", missingEnv: null };
  }

  // Pattern 1: $VAR or ${VAR}
  const dollarMatch = raw.match(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/);
  if (dollarMatch) {
    const varName = dollarMatch[1];
    const fromDotEnv = dotEnv[varName];
    if (fromDotEnv) return { apiKey: fromDotEnv, hasApiKey: true, source: `omp:.env (${varName})`, missingEnv: null };
    const fromProc = procEnv?.[varName];
    if (fromProc) return { apiKey: fromProc, hasApiKey: true, source: `env (${varName})`, missingEnv: null };
    return { apiKey: "", hasApiKey: false, source: `missing env (${varName})`, missingEnv: varName };
  }

  // Pattern 2: Pure UPPER_SNAKE_CASE env var name (standard OMP models.yml format, e.g. VULTURE_API_KEY)
  if (/^[A-Z][A-Z0-9_]{2,}$/.test(raw)) {
    const fromDotEnv = dotEnv[raw];
    if (fromDotEnv) return { apiKey: fromDotEnv, hasApiKey: true, source: `omp:.env (${raw})`, missingEnv: null };
    const fromProc = procEnv?.[raw];
    if (fromProc) return { apiKey: fromProc, hasApiKey: true, source: `env (${raw})`, missingEnv: null };
    return { apiKey: "", hasApiKey: false, source: `missing env (${raw})`, missingEnv: raw };
  }

  // Pattern 3: Literal API key
  return { apiKey: raw, hasApiKey: true, source: "models.yml (literal)", missingEnv: null };
}

function parseRoleRef(rawRole) {
  if (typeof rawRole !== "string" || !rawRole.trim()) return null;
  // Format: "vulture/deepseek-v4.1-flash:max" or "vulture/deepseek-v4.1-flash"
  const trimmed = rawRole.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0) return null;
  const providerId = trimmed.slice(0, slash).trim();
  const rest = trimmed.slice(slash + 1).trim();
  const modelId = rest.split(":")[0].trim();
  if (!providerId || !modelId) return null;
  return { providerId, modelId };
}

function pickDefaultSelection(providers, configObj) {
  const byId = new Map(providers.map((p) => [p.id, p]));
  const roles = configObj?.modelRoles && typeof configObj.modelRoles === "object" ? configObj.modelRoles : {};

  // Priority 1: OMP modelRoles.smol (fast/cheap model ideal for translation!)
  for (const roleKey of ["smol", "default"]) {
    const ref = parseRoleRef(roles[roleKey]);
    if (!ref) continue;
    const prov = byId.get(ref.providerId);
    if (prov && prov.models.some((m) => m.id === ref.modelId)) {
      return { providerId: prov.id, modelId: ref.modelId, reason: `omp:${roleKey}` };
    }
  }

  // Priority 2: First provider with a flash/deepseek/fast model
  for (const prov of providers) {
    const fast = prov.models.find((m) => /deepseek|flash|mini|lite|fast/i.test(m.id));
    if (fast) return { providerId: prov.id, modelId: fast.id, reason: "heuristic-fast" };
  }

  // Priority 3: First available model
  for (const prov of providers) {
    if (prov.models.length > 0) {
      return { providerId: prov.id, modelId: prov.models[0].id, reason: "first-available" };
    }
  }
  return { providerId: "", modelId: "", reason: "none" };
}

/**
 * Load all OMP providers & models from models.yml + config.yml + .env.
 * Returns both internal records (with resolved apiKey for server calls) and sanitized metadata for UI.
 */
export async function loadOmpCatalog({ explicitDir = "", env = process.env, forceRefresh = false } = {}) {
  const warnings = [];
  const resolved = await resolveOmpAgentDir({ explicitDir, env, forceRefresh });
  const agentDir = resolved.dir;
  const modelsPath = path.join(agentDir, "models.yml");
  const configPath = path.join(agentDir, "config.yml");
  const dotEnvPath = path.join(agentDir, ".env");

  let dotEnv = {};
  try {
    dotEnv = parseDotEnv(await fs.readFile(dotEnvPath, "utf8"));
  } catch (err) {
    if (err?.code !== "ENOENT") warnings.push(`Failed to read .env: ${err.message}`);
  }

  let configObj = {};
  try {
    configObj = parseSimpleYaml(await fs.readFile(configPath, "utf8"));
  } catch (err) {
    if (err?.code !== "ENOENT") warnings.push(`Failed to read config.yml: ${err.message}`);
  }

  let modelsObj = null;
  try {
    modelsObj = parseSimpleYaml(await fs.readFile(modelsPath, "utf8"));
  } catch (err) {
    if (err?.code === "ENOENT") {
      warnings.push(`models.yml not found in ${agentDir}`);
    } else {
      warnings.push(`Failed to read models.yml: ${err.message}`);
    }
  }

  const rawProviders =
    modelsObj?.providers && typeof modelsObj.providers === "object" && !Array.isArray(modelsObj.providers)
      ? modelsObj.providers
      : {};

  const internalProviders = [];
  for (const [providerId, cfg] of Object.entries(rawProviders)) {
    if (!cfg || typeof cfg !== "object") continue;
    const baseUrl = typeof cfg.baseUrl === "string" ? cfg.baseUrl.trim().replace(/\/+$/, "") : "";
    if (!baseUrl) {
      warnings.push(`Provider "${providerId}" skipped: missing baseUrl`);
      continue;
    }
    const api = typeof cfg.api === "string" && cfg.api.trim() ? cfg.api.trim() : "openai-completions";
    const keyInfo = resolveProviderApiKey(cfg, dotEnv, env);
    const headers = cfg.headers && typeof cfg.headers === "object" && !Array.isArray(cfg.headers) ? cfg.headers : {};
    const rawModels = Array.isArray(cfg.models) ? cfg.models : [];
    const models = rawModels
      .filter((m) => m && typeof m === "object" && typeof m.id === "string" && m.id.trim())
      .map((m) => ({
        id: m.id.trim(),
        name: typeof m.name === "string" && m.name.trim() ? m.name.trim() : m.id.trim(),
        reasoning: m.reasoning === true,
        thinkingMode:
          m.thinking && typeof m.thinking === "object" && typeof m.thinking.mode === "string"
            ? m.thinking.mode
            : null,
        thinkingEfforts:
          m.thinking && typeof m.thinking === "object" && Array.isArray(m.thinking.efforts)
            ? m.thinking.efforts.filter((e) => typeof e === "string")
            : null,
        contextWindow: typeof m.contextWindow === "number" ? m.contextWindow : null,
        maxTokens: typeof m.maxTokens === "number" ? m.maxTokens : null,
      }));

    internalProviders.push({
      id: providerId,
      baseUrl,
      api,
      auth: typeof cfg.auth === "string" ? cfg.auth : "apiKey",
      apiKey: keyInfo.apiKey,
      hasApiKey: keyInfo.hasApiKey,
      apiKeySource: keyInfo.source,
      missingEnv: keyInfo.missingEnv,
      headers,
      models,
    });
  }

  const publicProviders = internalProviders.map(({ apiKey: _secret, headers: _headers, ...pub }) => pub);
  const defaultSelection = pickDefaultSelection(publicProviders, configObj);

  return {
    agentDir,
    source: resolved.source,
    providers: publicProviders,
    internalProviders,
    defaultSelection,
    warnings,
  };
}
// --- end src/omp.mjs ---

// --- begin src/provider-store.mjs ---
// Plugin-owned independent provider & model registry for t3-translate-bridge.
// Stores providers & API keys in the plugin's own `<dataDir>/providers.json` (mode 0600).
// OMP (`src/omp.mjs`) is strictly an optional one-shot importer (auto-seeds once on first run
// if `providers.json` does not exist yet, or when the user clicks "Import from OMP").
// Zero runtime dependency on OMP once `providers.json` exists.


const ALLOWED_PROVIDER_APIS = new Set([
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
]);

function maskApiKey(key, auth = "apiKey") {
  if (String(auth || "").toLowerCase() === "none") return "";
  const raw = typeof key === "string" ? key.trim() : "";
  if (!raw) return "";
  if (raw.length <= 8) return "••••";
  return `${raw.slice(0, 4)}••••${raw.slice(-4)}`;
}

function normalizeModelEntry(raw) {
  if (typeof raw === "string") {
    const id = raw.trim();
    if (!id) return null;
    return {
      id,
      name: id,
      reasoning: false,
      thinkingMode: null,
      thinkingEfforts: null,
    };
  }
  if (!raw || typeof raw !== "object") return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) return null;
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id;
  const thinkingMode =
    typeof raw.thinkingMode === "string" && raw.thinkingMode.trim() ? raw.thinkingMode.trim() : null;
  const thinkingEfforts = Array.isArray(raw.thinkingEfforts)
    ? raw.thinkingEfforts.filter((e) => typeof e === "string" && e.trim()).map((e) => e.trim())
    : null;
  return {
    id,
    name,
    reasoning: raw.reasoning === true,
    thinkingMode,
    thinkingEfforts: thinkingEfforts && thinkingEfforts.length > 0 ? thinkingEfforts : null,
  };
}

function normalizeProviderId(raw) {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^A-Za-z0-9._-]/g, "");
  return cleaned;
}

function normalizeProviderRecord(raw, existing = null) {
  const id = normalizeProviderId(raw?.id);
  if (!id) throw new Error("Provider ID is required (letters, digits, '.', '_', '-').");

  const baseUrl = assertHttpUrl(String(raw?.baseUrl || "").trim(), `provider(${id}).baseUrl`);
  const apiRaw = String(raw?.api || existing?.api || "openai-completions").trim().toLowerCase();
  const api = ALLOWED_PROVIDER_APIS.has(apiRaw) ? apiRaw : "openai-completions";
  const authRaw = String(raw?.auth || existing?.auth || "apiKey").trim().toLowerCase();
  const auth = authRaw === "none" ? "none" : "apiKey";

  let apiKey = "";
  if (auth === "none") {
    apiKey = "";
  } else if (raw?.clearApiKey === true) {
    apiKey = "";
  } else if (typeof raw?.apiKey === "string" && raw.apiKey.trim()) {
    apiKey = raw.apiKey.trim();
  } else if (existing && typeof existing.apiKey === "string") {
    apiKey = existing.apiKey;
  }

  const isLocal = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(baseUrl);
  const hasApiKey = auth === "none" || Boolean(apiKey) || isLocal;
  const apiKeySource =
    auth === "none"
      ? "auth:none"
      : apiKey
        ? "plugin-config"
        : isLocal
          ? "local-no-key"
          : "missing";

  const rawHeaders =
    raw?.headers && typeof raw.headers === "object" && !Array.isArray(raw.headers)
      ? raw.headers
      : existing?.headers && typeof existing.headers === "object" && !Array.isArray(existing.headers)
        ? existing.headers
        : {};
  const headers = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    const key = String(k || "").trim();
    if (!key || v === undefined || v === null) continue;
    headers[key] = String(v);
  }

  const rawModels = Array.isArray(raw?.models) ? raw.models : existing?.models || [];
  const models = [];
  const seenModels = new Set();
  for (const item of rawModels) {
    const m = normalizeModelEntry(item);
    if (m && !seenModels.has(m.id)) {
      seenModels.add(m.id);
      models.push(m);
    }
  }

  const name = typeof raw?.name === "string" && raw.name.trim() ? raw.name.trim() : id;
  const source =
    typeof raw?.source === "string" && raw.source.trim()
      ? raw.source.trim()
      : existing?.source || "manual";

  return {
    id,
    name,
    baseUrl,
    api,
    auth,
    apiKey: apiKey || (isLocal && auth !== "none" ? "local" : ""),
    hasApiKey,
    apiKeySource,
    headers,
    models,
    source,
  };
}

function sanitizeProvider(rec) {
  return {
    id: rec.id,
    name: rec.name || rec.id,
    baseUrl: rec.baseUrl,
    api: rec.api,
    auth: rec.auth,
    hasApiKey: Boolean(rec.hasApiKey),
    apiKeySource: rec.apiKeySource || (rec.hasApiKey ? "plugin-config" : "missing"),
    apiKeyMasked: rec.apiKey && rec.apiKey !== "local" ? maskApiKey(rec.apiKey, rec.auth) : "",
    models: Array.isArray(rec.models) ? rec.models : [],
    source: rec.source || "manual",
  };
}

function pickStoreDefaultSelection(providers, preferred = null) {
  const byId = new Map(providers.map((p) => [p.id, p]));
  if (preferred?.providerId) {
    const prov = byId.get(preferred.providerId);
    if (prov && prov.models.length > 0) {
      const hasModel = preferred.modelId && prov.models.some((m) => m.id === preferred.modelId);
      return {
        providerId: prov.id,
        modelId: hasModel ? preferred.modelId : prov.models[0].id,
        reason: preferred.reason || "saved-default",
      };
    }
  }
  for (const prov of providers) {
    const fast = prov.models.find((m) => /deepseek|flash|mini|lite|fast/i.test(m.id));
    if (fast) return { providerId: prov.id, modelId: fast.id, reason: "heuristic-fast" };
  }
  for (const prov of providers) {
    if (prov.models.length > 0) {
      return { providerId: prov.id, modelId: prov.models[0].id, reason: "first-available" };
    }
  }
  return { providerId: "", modelId: "", reason: "none" };
}

export function createProviderStore({
  dataDir = "",
  env = process.env,
  loadOmp = loadOmpCatalog,
  log = () => {},
} = {}) {
  const filePath = dataDir ? path.join(dataDir, "providers.json") : "";
  let loaded = false;
  let loadPromise = null;
  let seededFromOmp = false;
  let providers = []; // internal records (with apiKey & headers)
  let defaultSelection = { providerId: "", modelId: "", reason: "none" };
  let warnings = [];
  let saveSeq = 0;
  let saveChain = Promise.resolve();

  function serialize() {
    return JSON.stringify(
      {
        version: 1,
        updatedAt: new Date().toISOString(),
        defaultSelection,
        providers: providers.map((p) => ({
          id: p.id,
          name: p.name,
          baseUrl: p.baseUrl,
          api: p.api,
          auth: p.auth,
          apiKey: p.apiKey === "local" && p.apiKeySource === "local-no-key" ? "" : p.apiKey,
          headers: p.headers,
          models: p.models,
          source: p.source,
        })),
      },
      null,
      2,
    );
  }

  function persist() {
    if (!filePath) return Promise.resolve();
    const doWrite = async () => {
      try {
        await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
        const tmp = `${filePath}.${process.pid}.${++saveSeq}.tmp`;
        await fs.writeFile(tmp, serialize(), { mode: 0o600 });
        await fs.rename(tmp, filePath);
      } catch (err) {
        log?.("Provider config save warning:", err instanceof Error ? err.message : String(err));
      }
    };
    saveChain = saveChain.then(doWrite, doWrite);
    return saveChain;
  }

  function persistSync() {
    if (!filePath || !loaded) return;
    try {
      fsSync.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      const tmp = `${filePath}.${process.pid}.${++saveSeq}.tmp`;
      fsSync.writeFileSync(tmp, serialize(), { mode: 0o600 });
      fsSync.renameSync(tmp, filePath);
    } catch (err) {
      log?.("Provider config sync save warning:", err instanceof Error ? err.message : String(err));
    }
  }

  function mergeImportedOmpCatalog(ompCat, { overwriteExisting = true } = {}) {
    const byId = new Map(providers.map((p) => [p.id, p]));
    let importedCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;

    for (const src of ompCat?.internalProviders || []) {
      const existing = byId.get(src.id) || null;
      if (existing && !overwriteExisting) {
        skippedCount += 1;
        continue;
      }
      try {
        const rec = normalizeProviderRecord(
          {
            id: src.id,
            name: src.id,
            baseUrl: src.baseUrl,
            api: src.api,
            auth: src.auth,
            apiKey: src.apiKey,
            headers: src.headers,
            models: src.models,
            source: `imported:omp (${ompCat.source || "omp"})`,
          },
          existing,
        );
        if (existing) {
          const idx = providers.findIndex((p) => p.id === src.id);
          if (idx >= 0) providers[idx] = rec;
          else providers.push(rec);
          updatedCount += 1;
        } else {
          providers.push(rec);
          importedCount += 1;
        }
        byId.set(rec.id, rec);
      } catch (err) {
        log?.(`Skipped OMP provider "${src.id}":`, err instanceof Error ? err.message : String(err));
      }
    }

    const ompDef = ompCat?.defaultSelection?.providerId
      ? {
          providerId: ompCat.defaultSelection.providerId,
          modelId: ompCat.defaultSelection.modelId || "",
          reason: `imported:${ompCat.defaultSelection.reason || "omp"}`,
        }
      : null;
    defaultSelection = pickStoreDefaultSelection(providers, defaultSelection.providerId ? defaultSelection : ompDef);
    return { importedCount, updatedCount, skippedCount };
  }

  async function ensureLoaded() {
    if (loaded) return;
    if (!loadPromise) {
      loadPromise = (async () => {
        warnings = [];
        // 1. Primary source of truth: plugin's own `<dataDir>/providers.json`
        if (filePath) {
          try {
            const raw = await fs.readFile(filePath, "utf8");
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === "object" && Array.isArray(parsed.providers)) {
              const loadedProviders = [];
              for (const entry of parsed.providers) {
                try {
                  loadedProviders.push(normalizeProviderRecord(entry));
                } catch (err) {
                  warnings.push(`Skipped invalid provider entry: ${err instanceof Error ? err.message : String(err)}`);
                }
              }
              providers = loadedProviders;
              defaultSelection = pickStoreDefaultSelection(providers, parsed.defaultSelection || null);
              loaded = true;
              return;
            }
          } catch (err) {
            if (err?.code !== "ENOENT") {
              warnings.push(`Failed to read providers.json: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }

        // 2. First-run one-time seed from OMP
        if (typeof loadOmp === "function") {
          try {
            const ompCat = await loadOmp({ explicitDir: "", env, forceRefresh: false });
            if (ompCat?.internalProviders?.length > 0) {
              mergeImportedOmpCatalog(ompCat, { overwriteExisting: true });
              seededFromOmp = true;
              loaded = true;
              await persist();
              return;
            }
          } catch {
            // OMP is optional; silently start with an empty self-managed provider list
          }
        }

        defaultSelection = pickStoreDefaultSelection(providers, null);
        loaded = true;
        if (filePath) {
          await persist();
        }
      })().finally(() => {
        loadPromise = null;
      });
    }
    await loadPromise;
  }

  function snapshot() {
    return {
      configPath: filePath,
      source: filePath ? "plugin-config" : "memory",
      seededFromOmp,
      providers: providers.map(sanitizeProvider),
      internalProviders: providers,
      defaultSelection: pickStoreDefaultSelection(providers, defaultSelection),
      warnings: [...warnings],
    };
  }

  return {
    filePath,
    async getSnapshot() {
      await ensureLoaded();
      return snapshot();
    },

    async upsertProvider(input = {}) {
      await ensureLoaded();
      const lookupId = normalizeProviderId(input.originalId || input.id);
      const existingIdx = lookupId ? providers.findIndex((p) => p.id === lookupId) : -1;
      const existing = existingIdx >= 0 ? providers[existingIdx] : null;
      const nextRec = normalizeProviderRecord(
        {
          ...input,
          source: input.source || (existing?.source && existing.source.startsWith("imported:") ? "manual" : "manual"),
        },
        existing,
      );

      // Guard against accidental ID collision when renaming to another existing provider's ID
      const conflictIdx = providers.findIndex((p, idx) => p.id === nextRec.id && idx !== existingIdx);
      if (conflictIdx >= 0) {
        throw new Error(`Provider ID "${nextRec.id}" already exists.`);
      }

      if (existingIdx >= 0) {
        providers[existingIdx] = nextRec;
      } else {
        providers.push(nextRec);
      }

      if (defaultSelection.providerId === lookupId && lookupId !== nextRec.id) {
        defaultSelection = { ...defaultSelection, providerId: nextRec.id };
      }
      defaultSelection = pickStoreDefaultSelection(providers, defaultSelection);
      await persist();
      return {
        provider: sanitizeProvider(nextRec),
        ...snapshot(),
      };
    },

    async deleteProvider(idRaw) {
      await ensureLoaded();
      const id = normalizeProviderId(idRaw);
      const before = providers.length;
      providers = providers.filter((p) => p.id !== id);
      if (providers.length === before) {
        throw new Error(`Provider "${id || idRaw}" not found.`);
      }
      if (defaultSelection.providerId === id) {
        defaultSelection = pickStoreDefaultSelection(providers, null);
      }
      await persist();
      return {
        deletedId: id,
        ...snapshot(),
      };
    },

    async importFromOmp({ ompAgentDir = "", overwriteExisting = true } = {}) {
      await ensureLoaded();
      if (typeof loadOmp !== "function") {
        throw new Error("OMP importer is not available.");
      }
      const ompCat = await loadOmp({ explicitDir: ompAgentDir, env, forceRefresh: true });
      const counts = mergeImportedOmpCatalog(ompCat, { overwriteExisting });
      if (counts.importedCount > 0 || counts.updatedCount > 0) {
        await persist();
      }
      return {
        ...counts,
        ompAgentDir: ompCat.agentDir,
        ompSource: ompCat.source,
        ompWarnings: ompCat.warnings || [],
        ...snapshot(),
      };
    },

    async dispose() {
      await saveChain;
    },

    disposeSync() {
      persistSync();
    },
  };
}
// --- end src/provider-store.mjs ---

// --- begin src/server-impl.mjs ---
// Server-side translation engine & T3X RPC handlers for t3-translate-bridge.
// Uses core utilities (synced inline by scripts/sync-core.mjs) and OMP provider loader.


const MAX_REPLY_CACHE = 500;
const MAX_PROMPT_CACHE = 500;
const MAX_CONCURRENCY = 4;
const MAX_RETRY_ATTEMPTS = 2;
const RETRY_BASE_MS = 900;
const PER_ATTEMPT_TIMEOUT_MS = 22_000;
const MAX_CALL_BUDGET_MS = 44_000; // Stays safely below RPC timeout
const CACHE_SAVE_DEBOUNCE_MS = 400;

function describeError(err) {
  return err instanceof Error ? err.message : String(err ?? "Unknown error");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createConcurrencyLimiter(limit) {
  let running = 0;
  const queue = [];
  return async function runLimited(work) {
    if (running >= limit) {
      await new Promise((resolve) => queue.push(resolve));
    }
    running += 1;
    try {
      return await work();
    } finally {
      running -= 1;
      queue.shift()?.();
    }
  };
}

function createPersistentCache(dataDir, log) {
  const filePath = dataDir ? path.join(dataDir, "translation-cache.json") : "";
  const replies = new Map(); // key -> { value, updatedAt }
  const prompts = new Map(); // "o:<hash>" | "e:<hash>" | "pm:<modelKey>" -> { value, updatedAt }
  let loaded = false;
  let loadPromise = null;
  let dirty = false;
  let saveTimer = null;
  let flushSeq = 0;
  let flushChain = Promise.resolve();

  async function ensureLoaded() {
    if (loaded) return;
    if (!filePath) {
      loaded = true;
      return;
    }
    if (!loadPromise) {
      loadPromise = (async () => {
        try {
          const raw = await fs.readFile(filePath, "utf8");
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === "object") {
            for (const [k, v] of Object.entries(parsed.replies || {})) {
              if (v && typeof v === "object" && v.value && !replies.has(k)) replies.set(k, v);
            }
            for (const [k, v] of Object.entries(parsed.prompts || {})) {
              if (v && typeof v === "object" && typeof v.value === "string" && !prompts.has(k)) prompts.set(k, v);
            }
          }
        } catch (err) {
          if (err?.code !== "ENOENT") {
            log?.("Cache load warning:", describeError(err));
          }
        } finally {
          loaded = true;
        }
      })().finally(() => {
        loadPromise = null;
      });
    }
    await loadPromise;
  }

  function evictOldest(map, maxSize) {
    while (map.size > maxSize) {
      const firstKey = map.keys().next().value;
      if (firstKey === undefined) break;
      map.delete(firstKey);
    }
  }

  function scheduleSave() {
    if (!filePath) return;
    dirty = true;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void flush();
    }, CACHE_SAVE_DEBOUNCE_MS);
    saveTimer.unref?.();
  }

  function serializePayload() {
    return JSON.stringify(
      {
        version: 2,
        updatedAt: new Date().toISOString(),
        replies: Object.fromEntries(replies),
        prompts: Object.fromEntries(prompts),
      },
      null,
      2,
    );
  }

  function flush() {
    if (!filePath) return Promise.resolve();
    const doWrite = async () => {
      try {
        await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
        const payload = serializePayload();
        const tmp = `${filePath}.${process.pid}.${++flushSeq}.tmp`;
        await fs.writeFile(tmp, payload, { mode: 0o600 });
        await fs.rename(tmp, filePath);
        dirty = false;
      } catch (err) {
        log?.("Cache flush warning:", describeError(err));
      }
    };
    flushChain = flushChain.then(doWrite, doWrite);
    return flushChain;
  }

  function flushSync() {
    const hadTimer = Boolean(saveTimer);
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (!filePath || (!dirty && !hadTimer)) return;
    try {
      fsSync.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      const payload = serializePayload();
      const tmp = `${filePath}.${process.pid}.${++flushSeq}.tmp`;
      fsSync.writeFileSync(tmp, payload, { mode: 0o600 });
      fsSync.renameSync(tmp, filePath);
      dirty = false;
    } catch (err) {
      log?.("Cache sync flush warning:", describeError(err));
    }
  }

  return {
    filePath,
    async getReply(key) {
      await ensureLoaded();
      const entry = replies.get(key);
      if (!entry) return null;
      replies.delete(key);
      replies.set(key, entry);
      return entry.value;
    },
    async setReply(key, value, { alias = false } = {}) {
      await ensureLoaded();
      replies.delete(key);
      replies.set(key, alias ? { value, updatedAt: Date.now(), alias: true } : { value, updatedAt: Date.now() });
      evictOldest(replies, MAX_REPLY_CACHE * 2);
      scheduleSave();
    },
    async getPromptByModelKey(modelScopedKey) {
      await ensureLoaded();
      return prompts.get(`pm:${modelScopedKey}`)?.value ?? null;
    },
    async rememberPrompt(originalText, englishText, modelScopedKey = "", extraDisplayPair = null) {
      await ensureLoaded();
      const origHash = hashText(originalText.trim());
      const engHash = hashText(englishText.trim());
      const now = Date.now();
      prompts.delete(`o:${engHash}`);
      prompts.set(`o:${engHash}`, { value: originalText, updatedAt: now });
      prompts.delete(`e:${origHash}`);
      prompts.set(`e:${origHash}`, { value: englishText, updatedAt: now });
      const keyList = Array.isArray(modelScopedKey) ? modelScopedKey : [modelScopedKey];
      for (const mk of keyList) {
        if (mk) {
          prompts.delete(`pm:${mk}`);
          prompts.set(`pm:${mk}`, { value: englishText, updatedAt: now });
        }
      }
      if (extraDisplayPair?.original && extraDisplayPair?.english) {
        const dOrig = String(extraDisplayPair.original).trim();
        const dEng = String(extraDisplayPair.english).trim();
        if (dOrig && dEng) {
          const dOrigHash = hashText(dOrig);
          const dEngHash = hashText(dEng);
          prompts.delete(`o:${dEngHash}`);
          prompts.set(`o:${dEngHash}`, { value: dOrig, updatedAt: now });
          prompts.delete(`e:${dOrigHash}`);
          prompts.set(`e:${dOrigHash}`, { value: dEng, updatedAt: now });
        }
      }
      evictOldest(prompts, MAX_PROMPT_CACHE * 3);
      scheduleSave();
      return { origHash, engHash };
    },
    async lookupPrompt(text) {
      await ensureLoaded();
      const id = hashText(String(text ?? "").trim());
      const orig = prompts.get(`o:${id}`)?.value ?? null;
      const eng = prompts.get(`e:${id}`)?.value ?? null;
      return { original: orig, english: eng };
    },
    async stats() {
      await ensureLoaded();
      let replyEntries = 0;
      for (const entry of replies.values()) {
        if (!entry?.alias) replyEntries += 1;
      }
      let promptPairs = 0;
      for (const k of prompts.keys()) {
        if (k.startsWith("o:")) promptPairs += 1;
      }
      return {
        replyEntries,
        promptEntries: promptPairs,
        filePath,
      };
    },
    async clear() {
      await ensureLoaded();
      let clearedReplies = 0;
      for (const entry of replies.values()) {
        if (!entry?.alias) clearedReplies += 1;
      }
      let clearedPrompts = 0;
      for (const k of prompts.keys()) {
        if (k.startsWith("o:")) clearedPrompts += 1;
      }
      replies.clear();
      prompts.clear();
      await flush();
      return { clearedReplies, clearedPrompts };
    },
    flush,
    flushSync,
    async dispose() {
      const hadTimer = Boolean(saveTimer);
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      if (dirty || hadTimer) {
        await flush();
      } else {
        await flushChain;
      }
    },
  };
}

function buildDisableThinkingBody(provider, modelMeta, disableThinking) {
  if (!disableThinking) return {};
  if (modelMeta?.thinkingMode === "none") return {};
  // Priority 1: Honor explicit OMP models.yml `thinking.mode: effort` (e.g. OpenAI-compatible gateways)
  if (modelMeta?.thinkingMode === "effort") {
    const efforts = Array.isArray(modelMeta.thinkingEfforts) ? modelMeta.thinkingEfforts : [];
    return { reasoning_effort: efforts.includes("none") ? "none" : "low" };
  }
  const modelId = String(modelMeta?.id || "").toLowerCase();
  const baseUrl = String(provider?.baseUrl || "").toLowerCase();
  if (modelId.includes("deepseek") || baseUrl.includes("deepseek")) {
    return { thinking: { type: "disabled" } };
  }
  if (modelId.includes("glm") || baseUrl.includes("bigmodel")) {
    return { thinking: { type: "disabled" } };
  }
  if (modelId.includes("qwen") || baseUrl.includes("dashscope")) {
    return { enable_thinking: false };
  }
  return {};
}

export function stripThinkingTags(text) {
  let out = String(text ?? "");
  // 1. Remove closed <think>...</think> blocks
  out = out.replace(/<think>[\s\S]*?<\/think>\s*/gi, "");
  // 2. Remove stray leading prefix ending in </think> (when relay omits opening tag)
  out = out.replace(/^[\s\S]*?<\/think>\s*/i, "");
  // 3. Remove unclosed trailing <think>... (prevents raw reasoning from leaking to Claude!)
  out = out.replace(/<think>[\s\S]*$/gi, "");
  return out.trim();
}

function extractChatCompletionText(data) {
  const msg = data?.choices?.[0]?.message;
  if (!msg) return "";
  if (typeof msg.content === "string") return stripThinkingTags(msg.content);
  if (Array.isArray(msg.content)) {
    const joined = msg.content
      .filter((part) => part && typeof part.text === "string")
      .map((part) => part.text)
      .join("");
    return stripThinkingTags(joined);
  }
  return "";
}

function extractResponsesText(data) {
  if (typeof data?.output_text === "string" && data.output_text.trim()) {
    return stripThinkingTags(data.output_text);
  }
  const outputs = Array.isArray(data?.output) ? data.output : [];
  const parts = [];
  for (const item of outputs) {
    if (!Array.isArray(item?.content)) continue;
    for (const c of item.content) {
      if (typeof c?.text === "string") parts.push(c.text);
    }
  }
  return stripThinkingTags(parts.join(""));
}

function extractAnthropicText(data) {
  const content = Array.isArray(data?.content) ? data.content : [];
  const parts = content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text);
  return stripThinkingTags(parts.join("\n"));
}

async function fetchJsonWithTimeout(url, init, fetchImpl = globalThis.fetch, timeoutMs = PER_ATTEMPT_TIMEOUT_MS) {
  const effectiveTimeout = Math.max(1500, timeoutMs);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`Request timed out after ${effectiveTimeout}ms`)),
    effectiveTimeout,
  );
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal });
    const text = await res.text();
    if (!res.ok) {
      const snippet = text.slice(0, 240).replace(/\s+/g, " ").trim();
      const err = new Error(`HTTP ${res.status}${snippet ? `: ${snippet}` : ""}`);
      err.status = res.status;
      throw err;
    }
    try {
      return JSON.parse(text);
    } catch (cause) {
      throw new Error(`Invalid JSON response from provider: ${describeError(cause)}`);
    }
  } finally {
    clearTimeout(timer);
  }
}

function appendEndpointPath(safeBaseUrl, endpointSuffix, { anthropic = false } = {}) {
  const u = new URL(safeBaseUrl);
  const cleanPath = u.pathname.replace(/\/+$/, "");
  if (anthropic) {
    if (!/\/messages$/i.test(cleanPath)) {
      u.pathname = cleanPath.endsWith("/v1") ? `${cleanPath}/messages` : `${cleanPath}/v1/messages`;
    }
    return u.toString();
  }
  const suffixRe = new RegExp(`${endpointSuffix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");
  if (!suffixRe.test(cleanPath)) {
    u.pathname = `${cleanPath}${endpointSuffix}`;
  }
  return u.toString();
}

export async function callOmpProvider({
  provider,
  modelId,
  systemPrompt,
  userInput,
  asJson = false,
  disableThinking = true,
  extraBody = {},
  timeoutMs = PER_ATTEMPT_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
}) {
  const safeBaseUrl = assertHttpUrl(provider.baseUrl, `provider(${provider.id}).baseUrl`);
  if (!provider.hasApiKey) {
    throw new Error(
      `Provider "${provider.id}" has no API key (${provider.apiKeySource || "missing"}). Configure it in Translate Bridge settings.`,
    );
  }
  const modelMeta = provider.models.find((m) => m.id === modelId) || { id: modelId };
  const api = String(provider.api || "openai-completions").toLowerCase();
  const baseHeaders = {
    "content-type": "application/json",
    ...(provider.headers && typeof provider.headers === "object" ? provider.headers : {}),
  };

  if (api === "anthropic-messages") {
    const url = appendEndpointPath(safeBaseUrl, "/messages", { anthropic: true });
    const headers = {
      ...baseHeaders,
      "anthropic-version": "2023-06-01",
      ...(provider.apiKey ? { "x-api-key": provider.apiKey } : {}),
    };
    const maxTokens =
      typeof modelMeta?.maxTokens === "number" && modelMeta.maxTokens > 0
        ? Math.min(8192, modelMeta.maxTokens)
        : /claude-3-haiku|claude-2|claude-instant/i.test(modelId)
          ? 4096
          : 8192;
    const body = {
      model: modelId,
      max_tokens: maxTokens,
      temperature: 0,
      system: systemPrompt,
      messages: [{ role: "user", content: userInput }],
      ...extraBody,
    };
    const data = await fetchJsonWithTimeout(
      url,
      { method: "POST", headers, body: JSON.stringify(body) },
      fetchImpl,
      timeoutMs,
    );
    const out = extractAnthropicText(data);
    if (!out) throw new Error(`Provider "${provider.id}" returned an empty response.`);
    return out;
  }

  if (api === "openai-responses") {
    const url = appendEndpointPath(safeBaseUrl, "/responses");
    const headers = {
      ...baseHeaders,
      ...(provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {}),
    };
    const body = {
      model: modelId,
      instructions: systemPrompt,
      input: userInput,
      temperature: 0,
      ...extraBody,
    };
    const data = await fetchJsonWithTimeout(
      url,
      { method: "POST", headers, body: JSON.stringify(body) },
      fetchImpl,
      timeoutMs,
    );
    const out = extractResponsesText(data);
    if (!out) throw new Error(`Provider "${provider.id}" returned an empty response.`);
    return out;
  }

  // Default: openai-completions
  const url = appendEndpointPath(safeBaseUrl, "/chat/completions");
  const headers = {
    ...baseHeaders,
    ...(provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {}),
  };
  const thinkingBody = buildDisableThinkingBody(provider, modelMeta, disableThinking);

  const attemptRequest = async (includeThinking, includeJsonFormat) => {
    const body = {
      model: modelId,
      stream: false,
      temperature: 0,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userInput },
      ],
      ...(includeJsonFormat ? { response_format: { type: "json_object" } } : {}),
      ...(includeThinking ? thinkingBody : {}),
      ...extraBody,
    };
    const data = await fetchJsonWithTimeout(
      url,
      { method: "POST", headers, body: JSON.stringify(body) },
      fetchImpl,
      timeoutMs,
    );
    return extractChatCompletionText(data);
  };

  const hasThinking = Object.keys(thinkingBody).length > 0;
  let out;
  try {
    out = await attemptRequest(hasThinking, asJson);
  } catch (err) {
    if (err?.status !== 400 && err?.status !== 422) throw err;
    // Staged downgrade: if both thinking param and json_object were sent, drop thinking first and keep json_object!
    if (hasThinking && asJson) {
      try {
        out = await attemptRequest(false, true);
      } catch (err2) {
        if (err2?.status === 400 || err2?.status === 422) {
          out = await attemptRequest(false, false);
        } else {
          throw err2;
        }
      }
    } else if (hasThinking || asJson) {
      out = await attemptRequest(false, false);
    } else {
      throw err;
    }
  }
  if (!out) throw new Error(`Provider "${provider.id}" returned an empty response.`);
  return out;
}

function buildExtraDisplayPair(text, translated, chipLabels) {
  if (!Array.isArray(chipLabels) || chipLabels.length === 0) return null;
  // Mirror composer.js's missing-chip safety net so persisted disk cache matches T3's actual sent text
  // even when the translation model dropped one or more [[T3_REF_N]] placeholders.
  const trStr = String(translated ?? "");
  const used = new Set();
  for (const m of trStr.matchAll(/\[\[T3_REF_(\d+)\]\]/g)) {
    const idx = Number(m[1]);
    if (Number.isInteger(idx) && idx >= 0 && idx < chipLabels.length) used.add(idx);
  }
  const missing = [];
  for (let i = 0; i < chipLabels.length; i += 1) {
    if (!used.has(i)) missing.push(`[[T3_REF_${i}]]`);
  }
  const reconciledTranslated = missing.length > 0 ? `${missing.join(" ")} ${trStr}`.trim() : trStr;

  const expandRefs = (str) =>
    String(str)
      .replace(/\[\[T3_REF_(\d+)\]\]/g, (_m, idxStr) => {
        const label = chipLabels[Number(idxStr)];
        return typeof label === "string" ? label : "";
      })
      .trim();
  return {
    original: expandRefs(text),
    english: expandRefs(reconciledTranslated),
  };
}

export function createTranslateService({
  dataDir = "",
  log = () => {},
  fetchImpl = globalThis.fetch,
  env = process.env,
  loadCatalog = loadOmpCatalog,
  providerStore = null,
  callBudgetMs = MAX_CALL_BUDGET_MS,
} = {}) {
  const cache = createPersistentCache(dataDir, log);
  const store = providerStore || createProviderStore({ dataDir, env, loadOmp: loadCatalog, log });
  const runLimited = createConcurrencyLimiter(MAX_CONCURRENCY);
  const inflightPrompts = new Map(); // cacheKey -> Promise
  const inflightReplies = new Map(); // cacheKey -> Promise

  async function getCatalog() {
    return store.getSnapshot();
  }

  function resolveCandidateChain(catalog, { providerId = "", modelId = "", fallbacks = [] } = {}) {
    const byId = new Map(catalog.internalProviders.map((p) => [p.id, p]));
    const chain = [];
    const seen = new Set();

    const pushCandidate = (pid, mid) => {
      const pId = String(pid || "").trim();
      const mId = String(mid || "").trim();
      if (!pId) return;
      const prov = byId.get(pId);
      if (!prov) return;
      const chosenModel = mId || prov.models[0]?.id || "";
      if (!chosenModel) return;
      const sig = `${prov.id}::${chosenModel}`;
      if (seen.has(sig)) return;
      seen.add(sig);
      chain.push({ provider: prov, modelId: chosenModel });
    };

    if (providerId) {
      pushCandidate(providerId, modelId);
    }
    if (chain.length === 0 && catalog.defaultSelection?.providerId) {
      const defProv = byId.get(catalog.defaultSelection.providerId);
      const canUseReqModel =
        !providerId &&
        modelId &&
        defProv &&
        Array.isArray(defProv.models) &&
        defProv.models.some((m) => m.id === modelId);
      pushCandidate(
        catalog.defaultSelection.providerId,
        canUseReqModel ? modelId : catalog.defaultSelection.modelId,
      );
    }

    if (Array.isArray(fallbacks)) {
      for (const fb of fallbacks) {
        if (fb && typeof fb === "object") {
          pushCandidate(fb.providerId, fb.modelId);
        }
      }
    }

    if (chain.length === 0 && catalog.internalProviders.length > 0) {
      const first = catalog.internalProviders.find((p) => p.models?.length > 0) || catalog.internalProviders[0];
      pushCandidate(first.id, first.models[0]?.id || "");
    }

    return chain;
  }

  async function completeWithFallback(req, systemPrompt, userInput, asJson, deadlineAt = Date.now() + callBudgetMs) {
    const catalog = await getCatalog();
    const chain = resolveCandidateChain(catalog, req);
    if (chain.length === 0) {
      throw new Error(
        "No configured translation provider/model found. Add a provider or import from OMP in Translate Bridge settings.",
      );
    }
    const extraBody = parseExtraBodyJson(req.extraBodyJson || "");
    const disableThinking = req.disableThinking !== false;
    const errors = [];

    for (const candidate of chain) {
      let lastErr = null;
      for (let attempt = 1; attempt <= MAX_RETRY_ATTEMPTS; attempt += 1) {
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 1000) {
          lastErr = new Error("Translation time budget exceeded");
          break;
        }
        try {
          const text = await runLimited(() =>
            callOmpProvider({
              provider: candidate.provider,
              modelId: candidate.modelId,
              systemPrompt,
              userInput,
              asJson,
              disableThinking,
              extraBody,
              timeoutMs: Math.min(PER_ATTEMPT_TIMEOUT_MS, remainingMs),
              fetchImpl,
            }),
          );
          return {
            text,
            providerId: candidate.provider.id,
            modelId: candidate.modelId,
          };
        } catch (err) {
          lastErr = err;
          const status = err?.status;
          if (status === 400 || status === 401 || status === 403 || status === 404 || status === 422) {
            break;
          }
          const delay = RETRY_BASE_MS * attempt;
          if (attempt < MAX_RETRY_ATTEMPTS && deadlineAt - Date.now() > delay + 2000) {
            await sleep(delay);
          } else {
            break;
          }
        }
      }
      errors.push(`${candidate.provider.id}/${candidate.modelId}: ${describeError(lastErr)}`);
    }

    throw new Error(errors.join("; "));
  }

  async function resolveEffectivePrimary(req) {
    const catalog = await getCatalog();
    const chain = resolveCandidateChain(catalog, req);
    return chain[0]
      ? { providerId: chain[0].provider.id, modelId: chain[0].modelId }
      : { providerId: normalizeString(req.providerId), modelId: normalizeString(req.modelId) };
  }

  return {
    async getProviders() {
      const snap = await store.getSnapshot();
      return {
        ok: true,
        configPath: snap.configPath,
        source: snap.source,
        seededFromOmp: snap.seededFromOmp,
        providers: snap.providers,
        defaultSelection: snap.defaultSelection,
        warnings: snap.warnings,
      };
    },

    async upsertProvider(req = {}) {
      const res = await store.upsertProvider(req || {});
      return {
        ok: true,
        provider: res.provider,
        configPath: res.configPath,
        source: res.source,
        providers: res.providers,
        defaultSelection: res.defaultSelection,
        warnings: res.warnings,
      };
    },

    async deleteProvider(req = {}) {
      const id = typeof req === "string" ? req : req?.id;
      const res = await store.deleteProvider(id);
      return {
        ok: true,
        deletedId: res.deletedId,
        configPath: res.configPath,
        source: res.source,
        providers: res.providers,
        defaultSelection: res.defaultSelection,
        warnings: res.warnings,
      };
    },

    async importFromOmp(req = {}) {
      const res = await store.importFromOmp({
        ompAgentDir: req?.ompAgentDir || "",
        overwriteExisting: req?.overwriteExisting !== false,
      });
      return {
        ok: true,
        importedCount: res.importedCount,
        updatedCount: res.updatedCount,
        skippedCount: res.skippedCount,
        ompAgentDir: res.ompAgentDir,
        ompSource: res.ompSource,
        ompWarnings: res.ompWarnings,
        configPath: res.configPath,
        source: res.source,
        providers: res.providers,
        defaultSelection: res.defaultSelection,
        warnings: res.warnings,
      };
    },

    // Legacy compatibility alias: returns plugin's own provider catalog (zero live OMP coupling)
    async getOmpProviders() {
      const snap = await store.getSnapshot();
      return {
        ok: true,
        agentDir: snap.configPath,
        configPath: snap.configPath,
        source: snap.source,
        providers: snap.providers,
        defaultSelection: snap.defaultSelection,
        warnings: snap.warnings,
      };
    },

    async translatePrompt(req = {}) {
      const text = typeof req.text === "string" ? req.text : "";
      if (!text.trim()) throw new Error("Prompt text is empty.");
      const targetLang = normalizeString(req.targetLang) || DEFAULT_SETTINGS.targetLang;
      const primary = await resolveEffectivePrimary(req);
      const modelScopedKey = promptCacheKey(targetLang, text, primary.providerId, primary.modelId);

      if (!req.force) {
        const cachedEng = await cache.getPromptByModelKey(modelScopedKey);
        if (cachedEng) {
          const extraPair = buildExtraDisplayPair(text, cachedEng, req.chipLabels);
          if (extraPair) {
            await cache.rememberPrompt(text, cachedEng, modelScopedKey, extraPair);
          }
          return {
            ok: true,
            translated: cachedEng,
            cached: true,
            providerId: primary.providerId,
            modelId: primary.modelId,
            originalHash: hashText(text.trim()),
            translatedHash: hashText(cachedEng.trim()),
          };
        }
        if (inflightPrompts.has(modelScopedKey)) {
          return inflightPrompts.get(modelScopedKey);
        }
      }

      const work = (async () => {
        const deadlineAt = Date.now() + callBudgetMs;
        const result = await completeWithFallback(req, toEnglishPrompt(targetLang), text, false, deadlineAt);
        const translated = result.text.trim();
        const usedModelKey = promptCacheKey(targetLang, text, result.providerId, result.modelId);
        const extraDisplayPair = buildExtraDisplayPair(text, translated, req.chipLabels);

        const modelKeys = usedModelKey !== modelScopedKey ? [usedModelKey, modelScopedKey] : [usedModelKey];
        const { origHash, engHash } = await cache.rememberPrompt(text, translated, modelKeys, extraDisplayPair);
        return {
          ok: true,
          translated,
          cached: false,
          providerId: result.providerId,
          modelId: result.modelId,
          originalHash: origHash,
          translatedHash: engHash,
        };
      })();

      if (!req.force) {
        inflightPrompts.set(modelScopedKey, work);
      }
      try {
        return await work;
      } finally {
        if (inflightPrompts.get(modelScopedKey) === work) {
          inflightPrompts.delete(modelScopedKey);
        }
      }
    },

    async translateReply(req = {}) {
      const source = typeof req.text === "string" ? req.text : "";
      if (!source.trim()) throw new Error("Reply text is empty.");
      const targetLang = normalizeString(req.targetLang) || DEFAULT_SETTINGS.targetLang;
      const primary = await resolveEffectivePrimary(req);
      const cacheKey = replyCacheKey(targetLang, source, primary.providerId, primary.modelId);

      if (!req.force) {
        const cached = await cache.getReply(cacheKey);
        if (cached) {
          return {
            ok: true,
            translation: cached.translation,
            blocksCount: Array.isArray(cached.translation?.blocks) ? cached.translation.blocks.length : 1,
            cached: true,
            providerId: cached.providerId || primary.providerId,
            modelId: cached.modelId || primary.modelId,
          };
        }
        if (inflightReplies.has(cacheKey)) {
          return inflightReplies.get(cacheKey);
        }
      }

      const work = (async () => {
        const deadlineAt = Date.now() + callBudgetMs;
        const allBlocks = splitBlocks(source);
        const blocks = allBlocks.filter(needsTranslation).map((b) => b.text);
        if (blocks.length === 0) {
          return {
            ok: true,
            translation: { whole: source },
            blocksCount: 0,
            cached: false,
            providerId: "",
            modelId: "",
          };
        }

        let translation = null;
        let usedProviderId = "";
        let usedModelId = "";

        // Strategy 1: Batched JSON block-by-block translation (preserves code blocks 100% & scales to long replies)
        if (blocks.length > 1 || allBlocks.some((b) => b.isCode)) {
          try {
            const batches = batchBlocks(blocks, { maxBlocks: 10, maxChars: 3500 });
            const batchResults = await Promise.all(
              batches.map(async (batch) => {
                const jsonRes = await completeWithFallback(
                  req,
                  blocksPrompt(targetLang),
                  JSON.stringify(batch),
                  true,
                  deadlineAt,
                );
                const parsed = extractJsonObject(jsonRes.text);
                if (
                  !Array.isArray(parsed?.blocks) ||
                  parsed.blocks.length !== batch.length ||
                  !parsed.blocks.every((item) => typeof item === "string")
                ) {
                  throw new Error("Block count mismatch in JSON response");
                }
                // Re-translate any individual block echoed verbatim in English
                const fixed = await Promise.all(
                  parsed.blocks.map(async (out, idx) => {
                    if (!untranslatedBlock(batch[idx], out)) return out;
                    if (deadlineAt - Date.now() <= 2500) return out;
                    try {
                      const single = await completeWithFallback(
                        req,
                        wholePrompt(targetLang),
                        batch[idx],
                        false,
                        deadlineAt,
                      );
                      return single.text;
                    } catch {
                      return out;
                    }
                  }),
                );
                return { blocks: fixed, providerId: jsonRes.providerId, modelId: jsonRes.modelId };
              }),
            );
            translation = { blocks: batchResults.flatMap((r) => r.blocks) };
            usedProviderId = batchResults[0]?.providerId || "";
            usedModelId = batchResults[0]?.modelId || "";
          } catch {
            // Fall through to whole-document translation
          }
        }

        // Strategy 2: Whole-document translation fallback (with single-block untranslated retry)
        if (!translation) {
          let wholeRes = await completeWithFallback(req, wholePrompt(targetLang), source, false, deadlineAt);
          if (untranslatedBlock(source, wholeRes.text) && deadlineAt - Date.now() > 3000) {
            const strictSystem = `${wholePrompt(targetLang)} You MUST translate the English prose into ${targetLang}; do not return the original English unchanged.`;
            try {
              const retried = await completeWithFallback(req, strictSystem, source, false, deadlineAt);
              if (!untranslatedBlock(source, retried.text)) {
                wholeRes = retried;
              }
            } catch {
              // Keep initial result
            }
          }
          translation = { whole: wholeRes.text };
          usedProviderId = wholeRes.providerId;
          usedModelId = wholeRes.modelId;
        }

        const hasUntranslatedText = translation.blocks
          ? translation.blocks.some((out, index) => untranslatedBlock(blocks[index], out))
          : untranslatedBlock(source, translation.whole);
        const record = {
          translation,
          providerId: usedProviderId,
          modelId: usedModelId,
        };
        if (!hasUntranslatedText) {
          const actualKey = replyCacheKey(targetLang, source, usedProviderId, usedModelId);
          await cache.setReply(actualKey, record);
          if (cacheKey && cacheKey !== actualKey) {
            await cache.setReply(cacheKey, record, { alias: true });
          }
        }

        return {
          ok: true,
          translation,
          blocksCount: Array.isArray(translation.blocks) ? translation.blocks.length : 1,
          cached: false,
          providerId: usedProviderId,
          modelId: usedModelId,
        };
      })();

      if (!req.force) {
        inflightReplies.set(cacheKey, work);
      }
      try {
        return await work;
      } finally {
        if (inflightReplies.get(cacheKey) === work) {
          inflightReplies.delete(cacheKey);
        }
      }
    },

    async lookupPrompt(req = {}) {
      const text = typeof req?.text === "string" ? req.text : "";
      if (!text.trim()) return { ok: true, original: null, english: null };
      const hit = await cache.lookupPrompt(text);
      return { ok: true, ...hit };
    },

    async testProvider(req = {}) {
      const started = Date.now();
      const targetLang = normalizeString(req?.targetLang) || DEFAULT_SETTINGS.targetLang;
      const sampleInput = "Fixed the race condition in the auth token refresh handler.";
      const res = await completeWithFallback(
        {
          providerId: req?.providerId || "",
          modelId: req?.modelId || "",
          disableThinking: req?.disableThinking !== false,
          extraBodyJson: req?.extraBodyJson || "",
          fallbacks: [],
        },
        wholePrompt(targetLang),
        sampleInput,
        false,
        Date.now() + callBudgetMs,
      );
      return {
        ok: true,
        latencyMs: Date.now() - started,
        sample: res.text,
        providerId: res.providerId,
        modelId: res.modelId,
      };
    },

    async getCacheStats() {
      const stats = await cache.stats();
      return { ok: true, ...stats };
    },

    async clearCache() {
      const res = await cache.clear();
      return { ok: true, ...res };
    },

    async dispose() {
      await Promise.all([cache.dispose(), store.dispose()]);
    },

    disposeSync() {
      cache.flushSync();
      store.disposeSync();
    },
  };
}

export function activate(t3x) {
  const service = createTranslateService({
    dataDir: t3x.dataDir,
    log: (...args) => t3x.log?.(...args),
  });

  const unregister = [];
  function handle(name, handler) {
    const off = t3x.handle(name, handler);
    if (typeof off === "function") unregister.push(off);
  }

  handle("getProviders", (data) => service.getProviders(data));
  handle("upsertProvider", (data) => service.upsertProvider(data));
  handle("deleteProvider", (data) => service.deleteProvider(data));
  handle("importFromOmp", (data) => service.importFromOmp(data));
  handle("getOmpProviders", (data) => service.getOmpProviders(data));
  handle("translatePrompt", (data) => service.translatePrompt(data));
  handle("translateReply", (data) => service.translateReply(data));
  handle("lookupPrompt", (data) => service.lookupPrompt(data));
  handle("testProvider", (data) => service.testProvider(data));
  handle("getCacheStats", () => service.getCacheStats());
  handle("clearCache", () => service.clearCache());

  t3x.log?.(`activated v${t3x.version}`);
  return async () => {
    try {
      await Promise.all(unregister.splice(0).map(async (off) => off()));
    } finally {
      await service.dispose();
    }
  };
}
// --- end src/server-impl.mjs ---
