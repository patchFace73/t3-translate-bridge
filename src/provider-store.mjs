// Plugin-owned independent provider & model registry for t3-translate-bridge.
// Stores providers & API keys in the plugin's own `<dataDir>/providers.json` (mode 0600).
// OMP (`src/omp.mjs`) is strictly an optional one-shot importer (auto-seeds once on first run
// if `providers.json` does not exist yet, or when the user clicks "Import from OMP").
// Zero runtime dependency on OMP once `providers.json` exists.

import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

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
