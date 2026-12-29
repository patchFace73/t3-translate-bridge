// RPC client wrapper bridging renderer to either:
// 1) Native T3 Code Electron main-process IPC (`window.__t3tbBridge.call`) — zero daemon, zero port!
// 2) Optional local HTTP bridge daemon (default http://127.0.0.1:18923) — fallback if desired.
// Bundled into standalone renderer IIFE. Do NOT use import/export.

function createBridgeClient({ getSettings }) {
  const MAX_PROMPT_MEM = 250;
  const MAX_REPLY_MEM = 150;
  let cachedCatalog = null;
  let activeTransport = "none"; // "ipc" | "http" | "none"
  let activeHttpBase = "";
  const promptMemory = new Map(); // hash -> { original, english }
  const replyMemory = new Map(); // cacheKey -> { translation, providerId, modelId }

  function touchBounded(map, key, val, maxSize) {
    map.delete(key);
    map.set(key, val);
    while (map.size > maxSize) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  function readSettings(overrideSettings) {
    if (overrideSettings) return normalizeSettings(overrideSettings);
    return typeof getSettings === "function"
      ? normalizeSettings(getSettings())
      : normalizeSettings(DEFAULT_SETTINGS);
  }

  function buildProviderPayload(settings) {
    const s = readSettings(settings);
    const eff = resolveEffectiveModelSelection(s, cachedCatalog);
    const fallbacks = [];
    if (s.fallbackProviderId) {
      if (cachedCatalog && Array.isArray(cachedCatalog.providers) && cachedCatalog.providers.length > 0) {
        const fbProv = cachedCatalog.providers.find((p) => p && p.id === s.fallbackProviderId);
        if (fbProv && Array.isArray(fbProv.models) && fbProv.models.length > 0) {
          const fbModel =
            s.fallbackModelId && fbProv.models.some((m) => m && m.id === s.fallbackModelId)
              ? s.fallbackModelId
              : fbProv.models[0].id;
          fallbacks.push({ providerId: fbProv.id, modelId: fbModel });
        }
      } else {
        fallbacks.push({
          providerId: s.fallbackProviderId,
          modelId: s.fallbackModelId || "",
        });
      }
    }
    return {
      targetLang: s.targetLang,
      providerId: eff.providerId,
      modelId: eff.modelId,
      fallbacks,
      disableThinking: s.disableThinking,
      extraBodyJson: s.extraBodyJson,
    };
  }

  const HTTP_RPC_TIMEOUT_MS = 46_000;
  const HTTP_HEALTH_TIMEOUT_MS = 1_500;

  async function fetchWithTimeout(url, init, timeoutMs) {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller
      ? setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs)
      : null;
    try {
      return await fetch(url, controller ? { ...init, signal: controller.signal } : init);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function callViaHttp(name, data, bridgeUrl) {
    const base = (bridgeUrl || T3TB_DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
    // Re-probe /health whenever HTTP transport isn't established OR bridgeUrl changed so dead ports fail in <=1.5s
    if (activeTransport !== "http" || activeHttpBase !== base) {
      const hRes = await fetchWithTimeout(`${base}/health`, { method: "GET" }, HTTP_HEALTH_TIMEOUT_MS);
      if (!hRes.ok) throw new Error(`HTTP bridge ${base} health check failed (${hRes.status})`);
    }
    const res = await fetchWithTimeout(
      `${base}/rpc/${encodeURIComponent(name)}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [T3TB_CLIENT_HEADER]: "1",
        },
        body: JSON.stringify(data ?? {}),
      },
      HTTP_RPC_TIMEOUT_MS,
    );
    const text = await res.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`HTTP bridge ${base} returned invalid JSON (HTTP ${res.status})`);
    }
    if (!res.ok || parsed?.ok === false) {
      throw new Error(parsed?.error || `HTTP bridge failed (${res.status})`);
    }
    activeTransport = "http";
    activeHttpBase = base;
    return parsed.result;
  }

  async function callViaIpc(name, data) {
    const bridge = typeof window !== "undefined" ? window.__t3tbBridge : null;
    if (!bridge || typeof bridge.call !== "function") {
      throw new Error("Native Electron IPC bridge (__t3tbBridge) is not available");
    }
    const result = await bridge.call(name, data);
    activeTransport = "ipc";
    return result;
  }

  async function callRpc(name, data, overrideSettings) {
    const s = readSettings(overrideSettings);
    if (s.transportMode === "http") {
      return callViaHttp(name, data, s.bridgeUrl);
    }
    if (s.transportMode === "ipc" || s.transportMode === "server") {
      return callViaIpc(name, data);
    }

    // Auto mode: prefer native Electron main-process IPC first, fall back to local HTTP bridge if unavailable
    if (activeTransport === "http") {
      try {
        return await callViaHttp(name, data, s.bridgeUrl);
      } catch (httpErr) {
        try {
          return await callViaIpc(name, data);
        } catch {
          throw httpErr;
        }
      }
    }

    try {
      return await callViaIpc(name, data);
    } catch (ipcErr) {
      try {
        return await callViaHttp(name, data, s.bridgeUrl);
      } catch (httpErr) {
        activeTransport = "none";
        throw new Error(
          t3tbT(
            `内置翻译引擎与本地桥接均不可用（内置 IPC: ${formatBridgeError(ipcErr)}；本地桥接 ${s.bridgeUrl}: ${formatBridgeError(httpErr)}）。`,
            `Both built-in IPC engine and local HTTP bridge failed (IPC: ${formatBridgeError(ipcErr)}; bridge ${s.bridgeUrl}: ${formatBridgeError(httpErr)}).`,
          ),
        );
      }
    }
  }

  return {
    getCachedCatalog() {
      return cachedCatalog;
    },

    getActiveTransport() {
      return activeTransport;
    },

    async getProviders(overrideSettings) {
      const res = await callRpc("getProviders", {}, overrideSettings);
      cachedCatalog = res;
      return res;
    },

    async upsertProvider(providerInput, overrideSettings) {
      const res = await callRpc("upsertProvider", providerInput || {}, overrideSettings);
      cachedCatalog = res;
      return res;
    },

    async deleteProvider(id, overrideSettings) {
      const res = await callRpc("deleteProvider", { id }, overrideSettings);
      cachedCatalog = res;
      return res;
    },

    async importFromOmp({ ompAgentDir = "", overwriteExisting = true } = {}, overrideSettings) {
      const res = await callRpc("importFromOmp", { ompAgentDir, overwriteExisting }, overrideSettings);
      cachedCatalog = res;
      return res;
    },

    async getOmpProviders(_opts = {}, overrideSettings) {
      return this.getProviders(overrideSettings);
    },

    rememberPromptLocal(original, english) {
      const origHash = hashText(String(original ?? "").trim());
      const engHash = hashText(String(english ?? "").trim());
      touchBounded(promptMemory, origHash, { original, english }, MAX_PROMPT_MEM);
      touchBounded(promptMemory, engHash, { original, english }, MAX_PROMPT_MEM);
    },

    getPromptLocal(text) {
      return promptMemory.get(hashText(String(text ?? "").trim())) || null;
    },

    async translatePrompt(text, settings, { force = false, chipLabels = null } = {}) {
      const payload = {
        text,
        force,
        ...(Array.isArray(chipLabels) && chipLabels.length > 0 ? { chipLabels } : {}),
        ...buildProviderPayload(settings),
      };
      const res = await callRpc("translatePrompt", payload, settings);
      if (res?.translated) {
        this.rememberPromptLocal(text, res.translated);
      }
      return res;
    },

    async translateReply(text, settings, { force = false } = {}) {
      const s = readSettings(settings);
      const eff = resolveEffectiveModelSelection(s, cachedCatalog);
      const effProvider = eff.providerId;
      const effModel = eff.modelId;
      const baseHash = replyCacheKey(s.targetLang, text);
      const key = `${effProvider}|${effModel}|${baseHash}`;
      if (!force && replyMemory.has(key)) {
        const hit = replyMemory.get(key);
        touchBounded(replyMemory, key, hit, MAX_REPLY_MEM);
        return { ok: true, cached: true, ...hit };
      }
      const payload = {
        text,
        force,
        ...buildProviderPayload(s),
      };
      const res = await callRpc("translateReply", payload, s);
      const isWholeEcho =
        typeof res?.translation?.whole === "string" && untranslatedBlock(text, res.translation.whole);
      if (res?.translation && !isWholeEcho) {
        const entry = {
          translation: res.translation,
          providerId: res.providerId || "",
          modelId: res.modelId || "",
        };
        touchBounded(replyMemory, key, entry, MAX_REPLY_MEM);
        if (res.providerId) {
          const resolvedKey = `${res.providerId}|${res.modelId || ""}|${baseHash}`;
          if (resolvedKey !== key) {
            touchBounded(replyMemory, resolvedKey, entry, MAX_REPLY_MEM);
          }
        }
      }
      return res;
    },

    async lookupPrompt(text) {
      const local = this.getPromptLocal(text);
      if (local) return { ok: true, ...local };
      const res = await callRpc("lookupPrompt", { text });
      if (res?.original && res?.english) {
        this.rememberPromptLocal(res.original, res.english);
      }
      return res;
    },

    async testProvider(settings) {
      return callRpc("testProvider", buildProviderPayload(settings), settings);
    },

    async getCacheStats() {
      return callRpc("getCacheStats", {});
    },

    async clearCache() {
      replyMemory.clear();
      promptMemory.clear();
      return callRpc("clearCache", {});
    },
  };
}
