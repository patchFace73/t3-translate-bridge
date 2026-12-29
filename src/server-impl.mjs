// Server-side translation engine & T3X RPC handlers for t3-translate-bridge.
// Uses core utilities (synced inline by scripts/sync-core.mjs) and OMP provider loader.

import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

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
