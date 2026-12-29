// AUTO-GENERATED from src/core.js by scripts/sync-core.mjs. Do not edit directly.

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
