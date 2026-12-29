// Native pure-DOM Settings Modal & Settings->General entry injector for t3-translate-bridge.
// Includes full self-managed Provider & Model CRUD (independent providers.json) + optional one-click OMP import.
// Zero dependency on t3code-extensions or React internals; zero innerHTML.
// Bundled into standalone renderer IIFE. Do NOT use import/export.

function createNativeSettingsUI({ client, getSettings, updateSettings, subscribeSettings, onClearCache }) {
  let overlayEl = null;
  let modalBodyEl = null;
  let unsub = null;
  let escHandler = null;
  let isOpen = false;
  let isRenderingModal = false;
  let pendingRerender = false;
  let lastSyncedSettings = null;
  let lastActiveMode = "bilingual";
  const LAST_MODE_KEY = "t3tb:last-active-mode:v1";

  const PROVIDER_PRESETS = [
    {
      label: "DeepSeek",
      id: "deepseek",
      api: "openai-completions",
      baseUrl: "https://api.deepseek.com/v1",
      auth: "apiKey",
      thinkingMode: "auto",
      modelsText: "deepseek-chat | DeepSeek Chat\ndeepseek-reasoner | DeepSeek Reasoner",
    },
    {
      label: "OpenAI",
      id: "openai",
      api: "openai-completions",
      baseUrl: "https://api.openai.com/v1",
      auth: "apiKey",
      thinkingMode: "auto",
      modelsText: "gpt-4o-mini | GPT-4o mini\ngpt-4.1-mini | GPT-4.1 mini",
    },
    {
      label: "Anthropic",
      id: "anthropic",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
      auth: "apiKey",
      thinkingMode: "auto",
      modelsText: "claude-haiku-4-5 | Claude Haiku 4.5\nclaude-3-5-haiku-latest | Claude 3.5 Haiku",
    },
    {
      label: "Ollama",
      id: "ollama",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      auth: "none",
      thinkingMode: "auto",
      modelsText: "qwen2.5:7b | Qwen 2.5 7B",
    },
    {
      label: "Custom",
      id: "custom-provider",
      api: "openai-completions",
      baseUrl: "https://api.example.com/v1",
      auth: "apiKey",
      thinkingMode: "auto",
      modelsText: "my-fast-model",
    },
  ];

  function rememberLastActiveMode(mode) {
    if (mode === "bilingual" || mode === "only") {
      lastActiveMode = mode;
      try {
        window.localStorage?.setItem?.(LAST_MODE_KEY, mode);
      } catch {
        // Ignore storage errors
      }
    }
  }

  function getLastActiveMode() {
    try {
      const saved = window.localStorage?.getItem?.(LAST_MODE_KEY);
      if (saved === "bilingual" || saved === "only") return saved;
    } catch {
      // Ignore storage errors
    }
    return lastActiveMode === "only" ? "only" : "bilingual";
  }

  const uiState = {
    catalog: client.getCachedCatalog(),
    loadingProviders: false,
    importingOmp: false,
    showOmpImportPanel: false,
    providerBanner: { ok: null, message: "" },
    confirmDeleteId: "",
    editor: null, // { mode: "add" | "edit", originalId, id, api, baseUrl, auth, apiKey, apiKeyMasked, hasApiKey, modelsText, thinkingMode, existingModels, saving, error }
    testState: { busy: false, ok: null, message: "" },
    cacheInfo: null,
    cacheNotice: "",
    extraBodyError: "",
    drafts: {
      ompAgentDir: "",
      targetLang: "",
      bridgeUrl: "",
      extraBodyJson: "",
    },
  };

  function syncDraftsFromSettings(s, { force = false } = {}) {
    const prev = lastSyncedSettings;
    if (force || !prev || prev.ompAgentDir !== s.ompAgentDir) uiState.drafts.ompAgentDir = s.ompAgentDir;
    if (force || !prev || prev.targetLang !== s.targetLang) uiState.drafts.targetLang = s.targetLang;
    if (force || !prev || prev.bridgeUrl !== s.bridgeUrl) uiState.drafts.bridgeUrl = s.bridgeUrl;
    if (force || !prev || prev.extraBodyJson !== s.extraBodyJson) uiState.drafts.extraBodyJson = s.extraBodyJson;
    lastSyncedSettings = s;
  }

  function el(tag, props = null, children = null) {
    const node = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === "className") node.className = v;
        else if (k === "textContent") node.textContent = v;
        else if (k === "value") node.value = v;
        else if (k === "checked") node.checked = Boolean(v);
        else if (k === "disabled") node.disabled = Boolean(v);
        else if (k.startsWith("on") && typeof v === "function") {
          node.addEventListener(k.slice(2).toLowerCase(), v);
        } else {
          node.setAttribute(k, String(v));
        }
      }
    }
    if (children !== null && children !== undefined) {
      const list = Array.isArray(children) ? children : [children];
      for (const child of list) {
        if (child === null || child === undefined || child === false) continue;
        if (typeof child === "string" || typeof child === "number") {
          node.appendChild(document.createTextNode(String(child)));
        } else {
          node.appendChild(child);
        }
      }
    }
    return node;
  }

  function makeSection(title, rows) {
    return el("section", { className: "t3tb-modal-section" }, [
      el("h3", { className: "t3tb-modal-section-title", textContent: title }),
      el("div", { className: "t3tb-modal-section-body" }, rows),
    ]);
  }

  function makeRow(label, description, control) {
    return el("div", { className: "t3tb-modal-row" }, [
      el("div", { className: "t3tb-modal-row-text" }, [
        el("div", { className: "t3tb-modal-row-label", textContent: label }),
        description ? el("div", { className: "t3tb-modal-row-desc", textContent: description }) : null,
      ]),
      el("div", { className: "t3tb-modal-row-control" }, [control]),
    ]);
  }

  function makeSelect(value, options, onChange, fieldName = null) {
    const select = el(
      "select",
      {
        className: "t3tb-select",
        "data-t3tb-field": fieldName || null,
        onChange: (e) => onChange(e.target.value),
      },
      options.map((opt) =>
        el("option", {
          value: opt.value,
          textContent: opt.label,
          selected: opt.value === value ? "selected" : null,
        }),
      ),
    );
    select.value = value;
    return select;
  }

  function makeSwitch(checked, onToggle, ariaLabel) {
    const btn = el(
      "button",
      {
        type: "button",
        role: "switch",
        "aria-checked": checked ? "true" : "false",
        "aria-label": ariaLabel || "",
        className: "t3tb-switch",
        "data-checked": checked ? "true" : "false",
        onClick: (e) => {
          e.preventDefault();
          const currentChecked = btn.getAttribute("aria-checked") === "true";
          onToggle(!currentChecked);
        },
      },
      [el("span", { className: "t3tb-switch-thumb" })],
    );
    return btn;
  }

  function makeDraftInput({ field, value, placeholder, type = "text", onInput, onCommit }) {
    return el("input", {
      type,
      className: "t3tb-input",
      "data-t3tb-field": field || null,
      value,
      placeholder,
      onInput: (e) => onInput(e.target.value),
      onBlur: (e) => {
        // Ignore synthetic blur fired synchronously when renderModalBody() clears/rebuilds DOM
        if (isRenderingModal) return;
        onCommit?.(e.target.value);
      },
      onKeyDown: (e) => {
        if (e.key === "Enter" && onCommit) {
          e.preventDefault();
          onCommit(e.target.value);
        }
      },
    });
  }

  function formatModelsToText(models) {
    if (!Array.isArray(models) || models.length === 0) return "";
    return models
      .map((m) => (m.name && m.name !== m.id ? `${m.id} | ${m.name}` : m.id))
      .join("\n");
  }

  function inferEditorThinkingMode(models) {
    if (!Array.isArray(models) || models.length === 0) return "auto";
    const modes = new Set(models.map((m) => m?.thinkingMode || null));
    if (modes.size === 1) {
      if (modes.has("effort")) return "effort";
      if (modes.has("none")) return "none";
      return "auto";
    }
    return "preserve";
  }

  function parseModelsText(text, existingModels = [], thinkingModePref = "auto") {
    const existingById = new Map((existingModels || []).map((m) => [m.id, m]));
    const out = [];
    const seen = new Set();
    const lines = String(text ?? "")
      .replace(/\r\n/g, "\n")
      .split(/[\n,]/)
      .map((l) => l.trim())
      .filter(Boolean);

    for (const line of lines) {
      const pipe = line.indexOf("|");
      const id = (pipe >= 0 ? line.slice(0, pipe) : line).trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const name = (pipe >= 0 ? line.slice(pipe + 1) : "").trim() || id;
      const prev = existingById.get(id);
      let thinkingMode = prev?.thinkingMode || null;
      let thinkingEfforts = prev?.thinkingEfforts || null;
      let reasoning = prev?.reasoning === true;
      if (thinkingModePref === "effort") {
        thinkingMode = "effort";
        thinkingEfforts = thinkingEfforts || ["low", "high"];
        reasoning = true;
      } else if (thinkingModePref === "none") {
        thinkingMode = "none";
        thinkingEfforts = null;
      } else if (thinkingModePref === "auto") {
        thinkingMode = null;
        thinkingEfforts = null;
      }
      out.push({
        id,
        name,
        reasoning,
        thinkingMode,
        thinkingEfforts,
      });
    }
    return out;
  }

  function openAddProvider(preset = null) {
    const p = preset || PROVIDER_PRESETS[0];
    uiState.confirmDeleteId = "";
    uiState.editor = {
      mode: "add",
      originalId: "",
      id: p.id,
      api: p.api,
      baseUrl: p.baseUrl,
      auth: p.auth,
      apiKey: "",
      clearApiKey: false,
      apiKeyMasked: "",
      hasApiKey: p.auth === "none",
      modelsText: p.modelsText,
      thinkingMode: p.thinkingMode || "auto",
      existingModels: [],
      saving: false,
      error: "",
    };
    renderModalBody();
  }

  function openEditProvider(prov) {
    if (!prov) return;
    uiState.confirmDeleteId = "";
    uiState.editor = {
      mode: "edit",
      originalId: prov.id,
      id: prov.id,
      api: prov.api || "openai-completions",
      baseUrl: prov.baseUrl || "",
      auth: prov.auth || "apiKey",
      apiKey: "",
      clearApiKey: false,
      apiKeyMasked: prov.apiKeyMasked || "",
      hasApiKey: Boolean(prov.hasApiKey),
      modelsText: formatModelsToText(prov.models),
      thinkingMode: inferEditorThinkingMode(prov.models),
      existingModels: Array.isArray(prov.models) ? prov.models : [],
      saving: false,
      error: "",
    };
    renderModalBody();
  }

  async function saveProviderEditor() {
    const ed = uiState.editor;
    if (!ed || ed.saving) return;
    const id = String(ed.id || "").trim();
    const baseUrl = String(ed.baseUrl || "").trim();
    const models = parseModelsText(ed.modelsText, ed.existingModels, ed.thinkingMode);
    if (!id) {
      ed.error = t3tbT("请填写供应商 ID（例如 deepseek / openai）。", "Provider ID is required.");
      renderModalBody();
      return;
    }
    if (!baseUrl) {
      ed.error = t3tbT("请填写接口地址 Base URL。", "Base URL is required.");
      renderModalBody();
      return;
    }
    if (models.length === 0) {
      ed.error = t3tbT("请至少填写一个模型 ID。", "Add at least one model ID.");
      renderModalBody();
      return;
    }

    ed.saving = true;
    ed.error = "";
    renderModalBody();

    try {
      const res = await client.upsertProvider({
        originalId: ed.mode === "edit" ? ed.originalId : undefined,
        id,
        name: id,
        api: ed.api,
        baseUrl,
        auth: ed.auth,
        apiKey: ed.auth === "none" ? "" : ed.apiKey,
        clearApiKey: Boolean(ed.auth !== "none" && ed.clearApiKey && !String(ed.apiKey || "").trim()),
        models,
      });
      uiState.catalog = res;
      const savedProv = res?.provider || res?.providers?.find((p) => p.id === id) || null;
      const latest = getSettings();
      // Select newly added provider if none configured yet, or follow rename / model changes
      if (!latest.providerId || (ed.mode === "edit" && latest.providerId === ed.originalId)) {
        const savedModels = Array.isArray(savedProv?.models) ? savedProv.models : models;
        const keepModel = savedModels.some((m) => m.id === latest.modelId)
          ? latest.modelId
          : savedModels[0]?.id || "";
        updateSettings({
          providerId: savedProv?.id || id,
          modelId: keepModel,
        });
      }
      if (ed.mode === "edit" && latest.fallbackProviderId === ed.originalId && savedProv?.id !== ed.originalId) {
        updateSettings({ fallbackProviderId: savedProv?.id || id });
      }
      uiState.editor = null;
      uiState.providerBanner = {
        ok: true,
        message: t3tbT(
          `已保存供应商 ${savedProv?.id || id}（${models.length} 个模型）到插件本地配置`,
          `Saved provider ${savedProv?.id || id} (${models.length} model(s)) to plugin config`,
        ),
      };
    } catch (err) {
      ed.saving = false;
      ed.error = formatBridgeError(err);
    }
    renderModalBody();
  }

  async function removeProvider(id) {
    if (!id) return;
    if (uiState.confirmDeleteId !== id) {
      uiState.confirmDeleteId = id;
      renderModalBody();
      return;
    }
    uiState.confirmDeleteId = "";
    try {
      const res = await client.deleteProvider(id);
      uiState.catalog = res;
      const latest = getSettings();
      const patch = {};
      if (latest.providerId === id) {
        patch.providerId = res?.defaultSelection?.providerId || "";
        patch.modelId = res?.defaultSelection?.modelId || "";
      }
      if (latest.fallbackProviderId === id) {
        patch.fallbackProviderId = "";
        patch.fallbackModelId = "";
      }
      if (Object.keys(patch).length > 0) updateSettings(patch);
      if (uiState.editor?.originalId === id) uiState.editor = null;
      uiState.providerBanner = {
        ok: true,
        message: t3tbT(`已删除供应商 ${id}`, `Deleted provider ${id}`),
      };
    } catch (err) {
      uiState.providerBanner = { ok: false, message: formatBridgeError(err) };
    }
    renderModalBody();
  }

  async function refreshProviders() {
    uiState.loadingProviders = true;
    renderModalBody();
    try {
      const res = await (typeof client.getProviders === "function"
        ? client.getProviders()
        : client.getOmpProviders({ forceRefresh: false }));
      uiState.catalog = res;
      const latest = getSettings();
      const providers = Array.isArray(res?.providers) ? res.providers : [];
      if (providers.length > 0) {
        const eff = resolveEffectiveModelSelection(latest, res);
        const patch = {};
        if (
          !latest.providerId ||
          !providers.some((p) => p.id === latest.providerId) ||
          (latest.modelId && eff.providerId === latest.providerId && eff.modelId !== latest.modelId)
        ) {
          if (eff.providerId) {
            patch.providerId = eff.providerId;
            patch.modelId = eff.modelId;
          }
        }
        if (latest.fallbackProviderId && !providers.some((p) => p.id === latest.fallbackProviderId)) {
          patch.fallbackProviderId = "";
          patch.fallbackModelId = "";
        }
        if (Object.keys(patch).length > 0) updateSettings(patch);
      }
    } catch (err) {
      uiState.providerBanner = { ok: false, message: formatBridgeError(err) };
    } finally {
      uiState.loadingProviders = false;
      renderModalBody();
    }
  }

  async function runImportFromOmp(overrideDir = null) {
    uiState.importingOmp = true;
    uiState.providerBanner = { ok: null, message: "" };
    renderModalBody();
    try {
      const dir = overrideDir !== null ? overrideDir : String(uiState.drafts.ompAgentDir ?? "").trim();
      const res = await client.importFromOmp({ ompAgentDir: dir, overwriteExisting: true });
      uiState.catalog = res;
      const latest = getSettings();
      const providers = Array.isArray(res?.providers) ? res.providers : [];
      if (providers.length > 0) {
        const eff = resolveEffectiveModelSelection(latest, res);
        const patch = {};
        if (
          !latest.providerId ||
          !providers.some((p) => p.id === latest.providerId) ||
          (latest.modelId && eff.providerId === latest.providerId && eff.modelId !== latest.modelId)
        ) {
          if (eff.providerId) {
            patch.providerId = eff.providerId;
            patch.modelId = eff.modelId;
          }
        }
        if (latest.fallbackProviderId && !providers.some((p) => p.id === latest.fallbackProviderId)) {
          patch.fallbackProviderId = "";
          patch.fallbackModelId = "";
        }
        if (Object.keys(patch).length > 0) updateSettings(patch);
      }
      const totalImported = (res?.importedCount || 0) + (res?.updatedCount || 0);
      if (totalImported > 0) {
        uiState.providerBanner = {
          ok: true,
          message: t3tbT(
            `已从 OMP (${res.ompAgentDir}) 导入：新增 ${res.importedCount}、更新 ${res.updatedCount} 个供应商到插件独立配置`,
            `Imported from OMP (${res.ompAgentDir}): +${res.importedCount} added, ${res.updatedCount} updated into plugin config`,
          ),
        };
      } else {
        const warn = Array.isArray(res?.ompWarnings) && res.ompWarnings.length > 0 ? `（${res.ompWarnings.join("; ")}）` : "";
        uiState.providerBanner = {
          ok: false,
          message: t3tbT(
            `未在 OMP 目录找到可导入的供应商${warn}`,
            `No importable providers found in OMP directory${warn}`,
          ),
        };
      }
    } catch (err) {
      uiState.providerBanner = { ok: false, message: formatBridgeError(err) };
    } finally {
      uiState.importingOmp = false;
      renderModalBody();
    }
  }

  async function refreshCacheStats() {
    try {
      uiState.cacheInfo = await client.getCacheStats();
      renderModalBody();
    } catch {
      // Ignore if backend unavailable
    }
  }

  async function runTest() {
    const settings = getSettings();
    const trimmedExtra = String(uiState.drafts.extraBodyJson ?? "").trim();
    if (trimmedExtra) {
      try {
        parseExtraBodyJson(trimmedExtra);
        uiState.extraBodyError = "";
      } catch (err) {
        const msg = formatBridgeError(err);
        uiState.extraBodyError = msg;
        uiState.testState = { busy: false, ok: false, message: msg };
        renderModalBody();
        return;
      }
    } else {
      uiState.extraBodyError = "";
    }

    const catalog = uiState.catalog || client.getCachedCatalog();
    const effModel = resolveEffectiveModelSelection(settings, catalog);
    const effective = normalizeSettings({
      ...settings,
      providerId: effModel.providerId || settings.providerId,
      modelId: effModel.modelId || settings.modelId,
      targetLang: String(uiState.drafts.targetLang ?? "").trim() || settings.targetLang,
      bridgeUrl: (String(uiState.drafts.bridgeUrl ?? "").trim() || settings.bridgeUrl).replace(/\/+$/, ""),
      extraBodyJson: trimmedExtra,
    });

    uiState.testState = { busy: true, ok: null, message: "" };
    renderModalBody();
    try {
      const res = await client.testProvider(effective);
      uiState.testState = {
        busy: false,
        ok: true,
        message: t3tbT(
          `连通成功 (${res.latencyMs}ms · ${res.providerId}/${res.modelId})：${res.sample}`,
          `OK (${res.latencyMs}ms · ${res.providerId}/${res.modelId}): ${res.sample}`,
        ),
      };
    } catch (err) {
      uiState.testState = {
        busy: false,
        ok: false,
        message: formatBridgeError(err),
      };
    }
    renderModalBody();
  }

  async function runClearCache() {
    uiState.cacheNotice = "";
    try {
      const res = await client.clearCache();
      onClearCache?.();
      uiState.cacheNotice = t3tbT(
        `已清空缓存（回复 ${res.clearedReplies} 条，提示词 ${res.clearedPrompts} 条）`,
        `Cleared cache (${res.clearedReplies} replies, ${res.clearedPrompts} prompts)`,
      );
      await refreshCacheStats();
    } catch (err) {
      uiState.cacheNotice = formatBridgeError(err);
      renderModalBody();
    }
  }

  function renderProviderEditorCard() {
    const ed = uiState.editor;
    if (!ed) return null;

    const presetRow =
      ed.mode === "add"
        ? el("div", { className: "t3tb-editor-presets" }, [
            el("span", { className: "t3tb-settings-note", textContent: t3tbT("快捷预设：", "Presets:") }),
            ...PROVIDER_PRESETS.map((p) =>
              el("button", {
                type: "button",
                className: "t3tb-chip",
                "data-active": String(ed.id === p.id && ed.baseUrl === p.baseUrl),
                textContent: p.label === "Custom" ? t3tbT("自定义", "Custom") : p.label,
                onClick: () => openAddProvider(p),
              }),
            ),
          ])
        : null;

    const keyPlaceholder =
      ed.mode === "edit" && ed.clearApiKey
        ? t3tbT("保存后将清除已存 Key（输入新 Key 则覆盖）", "Saved key will be cleared (or type a new key)")
        : ed.mode === "edit" && ed.hasApiKey && ed.apiKeyMasked
          ? t3tbT(`留空保持现有 Key (${ed.apiKeyMasked})`, `Leave blank to keep (${ed.apiKeyMasked})`)
          : "sk-...";
    const showPreserveOption =
      ed.mode === "edit" &&
      ed.existingModels.length > 0 &&
      (ed.thinkingMode === "preserve" || inferEditorThinkingMode(ed.existingModels) === "preserve");
    const thinkingOptions = [
      ...(showPreserveOption
        ? [{ value: "preserve", label: t3tbT("保留各模型原有设置", "Preserve per-model settings") }]
        : []),
      { value: "auto", label: t3tbT("自动适配（DeepSeek/GLM/Qwen）", "Auto (DeepSeek/GLM/Qwen)") },
      { value: "effort", label: t3tbT("OpenAI reasoning_effort (low/none)", "OpenAI reasoning_effort") },
      { value: "none", label: t3tbT("不发送思考参数", "None (default body only)") },
    ];

    return el("div", { className: "t3tb-provider-editor", "data-t3tb": "provider-editor" }, [
      el("div", { className: "t3tb-editor-header" }, [
        el("strong", {
          textContent:
            ed.mode === "edit"
              ? t3tbT(`编辑供应商：${ed.originalId}`, `Edit Provider: ${ed.originalId}`)
              : t3tbT("新增供应商", "Add Provider"),
        }),
        el("button", {
          type: "button",
          className: "t3tb-btn-inline",
          textContent: t3tbT("取消", "Cancel"),
          onClick: () => {
            uiState.editor = null;
            renderModalBody();
          },
        }),
      ]),
      presetRow,
      el("div", { className: "t3tb-editor-grid" }, [
        el("label", { className: "t3tb-editor-field" }, [
          el("span", { className: "t3tb-editor-label", textContent: t3tbT("供应商 ID", "Provider ID") }),
          makeDraftInput({
            field: "edit-id",
            value: ed.id,
            placeholder: "deepseek",
            onInput: (v) => {
              ed.id = v;
            },
          }),
        ]),
        el("label", { className: "t3tb-editor-field" }, [
          el("span", { className: "t3tb-editor-label", textContent: t3tbT("接口协议", "API Protocol") }),
          makeSelect(
            ed.api,
            [
              { value: "openai-completions", label: "OpenAI Compatible (/chat/completions)" },
              { value: "openai-responses", label: "OpenAI Responses (/responses)" },
              { value: "anthropic-messages", label: "Anthropic Messages (/v1/messages)" },
            ],
            (val) => {
              ed.api = val;
              renderModalBody();
            },
            "edit-api",
          ),
        ]),
        el("label", { className: "t3tb-editor-field t3tb-editor-field-full" }, [
          el("span", { className: "t3tb-editor-label", textContent: "Base URL" }),
          makeDraftInput({
            field: "edit-baseUrl",
            value: ed.baseUrl,
            placeholder: "https://api.deepseek.com/v1",
            onInput: (v) => {
              ed.baseUrl = v;
            },
          }),
        ]),
        el("label", { className: "t3tb-editor-field" }, [
          el("span", { className: "t3tb-editor-label", textContent: t3tbT("鉴权方式", "Authentication") }),
          makeSelect(
            ed.auth,
            [
              { value: "apiKey", label: "API Key" },
              { value: "none", label: t3tbT("无需鉴权（本地模型）", "None (Local)") },
            ],
            (val) => {
              ed.auth = val;
              renderModalBody();
            },
            "edit-auth",
          ),
        ]),
        ed.auth !== "none"
          ? el("label", { className: "t3tb-editor-field" }, [
              el("div", { className: "t3tb-editor-header" }, [
                el("span", { className: "t3tb-editor-label", textContent: "API Key" }),
                ed.mode === "edit" && ed.hasApiKey
                  ? el("button", {
                      type: "button",
                      className: "t3tb-btn-inline",
                      "data-t3tb-action": "toggle-clear-key",
                      textContent: ed.clearApiKey
                        ? t3tbT("取消清除 Key", "Keep saved key")
                        : t3tbT("清除已保存 Key", "Clear saved key"),
                      onClick: (e) => {
                        e.preventDefault();
                        ed.clearApiKey = !ed.clearApiKey;
                        if (ed.clearApiKey) ed.apiKey = "";
                        renderModalBody();
                      },
                    })
                  : null,
              ]),
              makeDraftInput({
                field: "edit-apiKey",
                type: "password",
                value: ed.apiKey,
                placeholder: keyPlaceholder,
                onInput: (v) => {
                  ed.apiKey = v;
                  if (v.trim()) ed.clearApiKey = false;
                },
              }),
            ])
          : el("label", { className: "t3tb-editor-field" }, [
              el("span", { className: "t3tb-editor-label", textContent: t3tbT("思考参数策略", "Thinking Param") }),
              makeSelect(
                ed.thinkingMode,
                thinkingOptions,
                (val) => {
                  ed.thinkingMode = val;
                },
                "edit-thinking",
              ),
            ]),
        ed.auth !== "none"
          ? el("label", { className: "t3tb-editor-field t3tb-editor-field-full" }, [
              el("span", {
                className: "t3tb-editor-label",
                textContent: t3tbT("思考参数策略（关闭深度思考时）", "Thinking Strategy (when disabling thinking)"),
              }),
              makeSelect(
                ed.thinkingMode,
                thinkingOptions,
                (val) => {
                  ed.thinkingMode = val;
                },
                "edit-thinking",
              ),
            ])
          : null,
        el("label", { className: "t3tb-editor-field t3tb-editor-field-full" }, [
          el("span", {
            className: "t3tb-editor-label",
            textContent: t3tbT("模型列表（每行一个，格式：模型ID 或 模型ID | 显示名）", "Models (one per line: model-id or model-id | Display Name)"),
          }),
          el("textarea", {
            className: "t3tb-textarea",
            rows: "3",
            "data-t3tb-field": "edit-models",
            value: ed.modelsText,
            placeholder: "deepseek-chat | DeepSeek Chat\ngpt-4o-mini",
            onInput: (e) => {
              ed.modelsText = e.target.value;
            },
          }),
        ]),
      ]),
      ed.error ? el("div", { className: "t3tb-settings-err", textContent: ed.error }) : null,
      el("div", { className: "t3tb-editor-actions" }, [
        el("button", {
          type: "button",
          className: "t3tb-btn t3tb-btn-primary",
          "data-t3tb-action": "save-provider",
          disabled: ed.saving,
          textContent: ed.saving ? t3tbT("保存中…", "Saving…") : t3tbT("保存供应商", "Save Provider"),
          onClick: () => void saveProviderEditor(),
        }),
        el("button", {
          type: "button",
          className: "t3tb-btn",
          disabled: ed.saving,
          textContent: t3tbT("取消", "Cancel"),
          onClick: () => {
            uiState.editor = null;
            renderModalBody();
          },
        }),
      ]),
    ]);
  }

  function renderModalBody() {
    if (!isOpen || !modalBodyEl) return;
    if (isRenderingModal) {
      pendingRerender = true;
      return;
    }
    isRenderingModal = true;
    try {
      let focusedField = null;
      let selStart = null;
      let selEnd = null;
      const active = typeof document !== "undefined" ? document.activeElement : null;
      if (active && modalBodyEl.contains(active) && typeof active.getAttribute === "function") {
        focusedField = active.getAttribute("data-t3tb-field");
        if (typeof active.selectionStart === "number") {
          selStart = active.selectionStart;
          selEnd = active.selectionEnd;
        }
      }
      const prevScrollTop = modalBodyEl.scrollTop || 0;

      const settings = getSettings();
      const catalog = uiState.catalog || client.getCachedCatalog();
      const providers = Array.isArray(catalog?.providers) ? catalog.providers : [];
      const activeProvider =
        providers.find((p) => p.id === settings.providerId) ||
        providers.find((p) => p.id === catalog?.defaultSelection?.providerId) ||
        providers[0] ||
        null;
      const activeModels = Array.isArray(activeProvider?.models) ? activeProvider.models : [];
      const hasSavedActiveModel = Boolean(settings.modelId && activeModels.some((m) => m.id === settings.modelId));
      const hasDefaultActiveModel = Boolean(
        activeProvider?.id === catalog?.defaultSelection?.providerId &&
          catalog?.defaultSelection?.modelId &&
          activeModels.some((m) => m.id === catalog.defaultSelection.modelId),
      );
      const selectedModelId = hasSavedActiveModel
        ? settings.modelId
        : hasDefaultActiveModel
          ? catalog.defaultSelection.modelId
          : activeModels[0]?.id || "";

      const fallbackProvider = providers.find((p) => p.id === settings.fallbackProviderId) || null;
      const fallbackModels = Array.isArray(fallbackProvider?.models) ? fallbackProvider.models : [];
      const selectedFallbackModelId =
        settings.fallbackModelId && fallbackModels.some((m) => m.id === settings.fallbackModelId)
          ? settings.fallbackModelId
          : fallbackModels[0]?.id || "";

      const transportLabel =
        client.getActiveTransport() === "ipc"
          ? t3tbT("内置主进程引擎", "Built-in IPC")
          : client.getActiveTransport() === "http"
            ? t3tbT("本地 HTTP 桥接", "Local HTTP")
            : "";

      const toggleDriver = (drv) => {
        const cur = new Set(settings.enabledDrivers);
        if (cur.has(drv)) cur.delete(drv);
        else cur.add(drv);
        const next = [...cur];
        updateSettings({ enabledDrivers: next.length > 0 ? next : ["claude"] });
      };

      // Section 1: Active Translation Model Selection
      const modelSection = makeSection(t3tbT("当前翻译模型", "Translation Model"), [
        makeRow(
          t3tbT("主 Provider", "Primary Provider"),
          activeProvider
            ? `${activeProvider.baseUrl} · ${activeProvider.api} · ${
                activeProvider.hasApiKey
                  ? activeProvider.apiKeyMasked
                    ? t3tbT(`Key 已保存 (${activeProvider.apiKeyMasked})`, `Key saved (${activeProvider.apiKeyMasked})`)
                    : t3tbT(`鉴权就绪 (${activeProvider.apiKeySource})`, `Auth ready (${activeProvider.apiKeySource})`)
                  : t3tbT("缺少 API Key（请在下方编辑）", "Missing API key (edit below)")
              }`
            : t3tbT("尚未配置供应商，请在下方新增或从 OMP 导入", "No provider configured; add one below or import from OMP"),
          providers.length > 0
            ? makeSelect(
                activeProvider?.id || "",
                providers.map((p) => ({
                  value: p.id,
                  label: `${p.id} (${p.models.length}${p.hasApiKey ? "" : " · no key"})`,
                })),
                (val) => {
                  const nextProv = providers.find((p) => p.id === val);
                  updateSettings({
                    providerId: val,
                    modelId: nextProv?.models?.[0]?.id || "",
                  });
                },
              )
            : el("button", {
                type: "button",
                className: "t3tb-btn",
                textContent: t3tbT("+ 新增供应商", "+ Add Provider"),
                onClick: () => openAddProvider(),
              }),
        ),
        makeRow(
          t3tbT("主翻译模型", "Primary Model"),
          t3tbT("在下方「供应商与模型管理」中可自由增删模型", "Add or edit models anytime in Providers & Models below"),
          activeModels.length > 0
            ? makeSelect(
                selectedModelId,
                activeModels.map((m) => ({
                  value: m.id,
                  label: m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id,
                })),
                (val) => updateSettings({ providerId: activeProvider?.id || "", modelId: val }),
              )
            : el("span", { className: "t3tb-settings-note", textContent: t3tbT("无可用模型", "No models") }),
        ),
        makeRow(
          t3tbT("备用回退 Provider", "Fallback Provider"),
          t3tbT("主模型失败或超时时自动回退（可选）", "Optional backup provider when primary fails"),
          makeSelect(
            settings.fallbackProviderId || "__none__",
            [
              { value: "__none__", label: t3tbT("不启用回退", "None") },
              ...providers.map((p) => ({ value: p.id, label: p.id })),
            ],
            (val) => {
              if (val === "__none__") {
                updateSettings({ fallbackProviderId: "", fallbackModelId: "" });
                return;
              }
              const nextProv = providers.find((p) => p.id === val);
              updateSettings({
                fallbackProviderId: val,
                fallbackModelId: nextProv?.models?.[0]?.id || "",
              });
            },
          ),
        ),
        fallbackProvider && fallbackModels.length > 0
          ? makeRow(
              t3tbT("备用回退模型", "Fallback Model"),
              "",
              makeSelect(
                selectedFallbackModelId,
                fallbackModels.map((m) => ({
                  value: m.id,
                  label: m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id,
                })),
                (val) => updateSettings({ fallbackModelId: val }),
              ),
            )
          : null,
        makeRow(
          t3tbT("连通性测试", "Connection Test"),
          uiState.testState.message || t3tbT("发送一句测试英文验证模型与 API Key", "Run a quick translation check"),
          el("button", {
            type: "button",
            className: "t3tb-btn",
            disabled: uiState.testState.busy || providers.length === 0,
            textContent: uiState.testState.busy ? t3tbT("测试中…", "Testing…") : t3tbT("测试翻译", "Test"),
            onClick: () => void runTest(),
          }),
        ),
        uiState.testState.ok === true
          ? el("div", { className: "t3tb-settings-ok t3tb-modal-banner", textContent: uiState.testState.message })
          : null,
        uiState.testState.ok === false
          ? el("div", { className: "t3tb-settings-err t3tb-modal-banner", textContent: uiState.testState.message })
          : null,
      ]);

      // Section 2: Self-Managed Provider & Model Registry (+ Optional One-Click OMP Import)
      const providerRows = [
        makeRow(
          t3tbT("插件独立配置库", "Plugin Provider Registry"),
          catalog?.configPath
            ? `${catalog.configPath} · ${providers.length} ${t3tbT("个供应商", "provider(s)")}${transportLabel ? ` · ${transportLabel}` : ""}`
            : t3tbT("独立保存于插件本地 providers.json，不绑定外部工具", "Stored locally in plugin providers.json, independent of external tools"),
          el("div", { className: "t3tb-provider-toolbar" }, [
            el("button", {
              type: "button",
              className: "t3tb-btn t3tb-btn-primary",
              "data-t3tb-action": "add-provider",
              textContent: t3tbT("+ 新增供应商", "+ Add"),
              onClick: () => openAddProvider(),
            }),
            el("button", {
              type: "button",
              className: "t3tb-btn",
              "data-t3tb-action": "import-omp",
              disabled: uiState.importingOmp,
              textContent: uiState.importingOmp ? t3tbT("导入中…", "Importing…") : t3tbT("从 OMP 导入", "Import OMP"),
              title: t3tbT("一次性读取本机或 WSL ~/.omp/agent 配置导入到本插件（后续不再依赖 OMP）", "One-shot import from local or WSL ~/.omp/agent into plugin config"),
              onClick: () => void runImportFromOmp(),
            }),
            el("button", {
              type: "button",
              className: "t3tb-btn-inline",
              title: t3tbT("自定义 OMP 导入目录", "Custom OMP import directory"),
              textContent: uiState.showOmpImportPanel ? t3tbT("收起目录", "Hide dir") : t3tbT("目录…", "Dir…"),
              onClick: () => {
                uiState.showOmpImportPanel = !uiState.showOmpImportPanel;
                renderModalBody();
              },
            }),
          ]),
        ),
        uiState.showOmpImportPanel
          ? makeRow(
              t3tbT("OMP 导入源目录（可选）", "OMP Import Source Dir"),
              t3tbT("留空自动探测本机 / WSL ~/.omp/agent，仅在点击导入时读取一次", "Leave empty to auto-detect local / WSL ~/.omp/agent on import"),
              el("div", { className: "t3tb-provider-toolbar" }, [
                makeDraftInput({
                  field: "ompAgentDir",
                  value: uiState.drafts.ompAgentDir,
                  placeholder: "~/.omp/agent",
                  onInput: (v) => {
                    uiState.drafts.ompAgentDir = v;
                  },
                  onCommit: (v) => {
                    const trimmed = String(v ?? "").trim();
                    uiState.drafts.ompAgentDir = trimmed;
                    if (trimmed !== settings.ompAgentDir) updateSettings({ ompAgentDir: trimmed });
                  },
                }),
                el("button", {
                  type: "button",
                  className: "t3tb-btn",
                  disabled: uiState.importingOmp,
                  textContent: t3tbT("立即导入", "Import"),
                  onClick: () => void runImportFromOmp(String(uiState.drafts.ompAgentDir ?? "").trim()),
                }),
              ]),
            )
          : null,
        uiState.providerBanner.message
          ? el("div", {
              className: `${uiState.providerBanner.ok === false ? "t3tb-settings-err" : "t3tb-settings-ok"} t3tb-modal-banner`,
              textContent: uiState.providerBanner.message,
            })
          : null,
        Array.isArray(catalog?.warnings) && catalog.warnings.length > 0
          ? el("div", { className: "t3tb-settings-note t3tb-modal-banner", textContent: catalog.warnings.join(" | ") })
          : null,
        renderProviderEditorCard(),
        ...(providers.length === 0
          ? [
              el("div", {
                className: "t3tb-settings-note t3tb-modal-banner",
                textContent: t3tbT(
                  "当前没有已保存的供应商。点击「+ 新增供应商」手动配置（支持 DeepSeek / OpenAI / Anthropic / Ollama / 自定义兼容接口），或点击「从 OMP 导入」一键迁移。",
                  "No providers saved yet. Click '+ Add' to configure DeepSeek/OpenAI/Anthropic/Ollama/Custom, or click 'Import OMP'.",
                ),
              }),
            ]
          : providers.map((prov) => {
              const previewModels = (prov.models || []).slice(0, 3).map((m) => m.id).join(", ");
              const extraCount = Math.max(0, (prov.models || []).length - 3);
              const keyDesc =
                prov.auth === "none"
                  ? t3tbT("无需 Key", "No key")
                  : prov.hasApiKey
                    ? prov.apiKeyMasked
                      ? `Key ${prov.apiKeyMasked}`
                      : t3tbT("Key 就绪", "Key ready")
                    : t3tbT("缺少 Key", "Missing key");
              const isConfirming = uiState.confirmDeleteId === prov.id;
              return el("div", { className: "t3tb-modal-row t3tb-provider-item", "data-provider-id": prov.id }, [
                el("div", { className: "t3tb-modal-row-text" }, [
                  el("div", { className: "t3tb-provider-item-head" }, [
                    el("span", { className: "t3tb-modal-row-label", textContent: prov.id }),
                    el("span", { className: "t3tb-badge-subtle", textContent: prov.api }),
                    el("span", {
                      className: `t3tb-badge-subtle${prov.hasApiKey ? "" : " t3tb-badge-warn"}`,
                      textContent: keyDesc,
                    }),
                  ]),
                  el("div", {
                    className: "t3tb-modal-row-desc",
                    textContent: `${prov.baseUrl} · ${(prov.models || []).length} ${t3tbT("个模型", "model(s)")}${previewModels ? ` (${previewModels}${extraCount > 0 ? ` +${extraCount}` : ""})` : ""}`,
                  }),
                ]),
                el("div", { className: "t3tb-modal-row-control" }, [
                  el("button", {
                    type: "button",
                    className: "t3tb-btn-inline",
                    "data-t3tb-action": "edit-provider",
                    textContent: t3tbT("编辑", "Edit"),
                    onClick: () => openEditProvider(prov),
                  }),
                  el("button", {
                    type: "button",
                    className: `t3tb-btn-inline${isConfirming ? " t3tb-btn-danger" : ""}`,
                    "data-t3tb-action": "delete-provider",
                    textContent: isConfirming ? t3tbT("确认删除?", "Confirm?") : t3tbT("删除", "Delete"),
                    onClick: () => void removeProvider(prov.id),
                  }),
                ]),
              ]);
            })),
      ];
      const registrySection = makeSection(t3tbT("供应商与模型管理", "Providers & Models"), providerRows);

      // Section 3: Translation Mode & Scope
      const behaviorSection = makeSection(t3tbT("翻译模式与范围", "Translation Mode & Scope"), [
        makeRow(
          t3tbT("展示模式", "Display Mode"),
          t3tbT("双语对照 / 仅显示译文 / 关闭", "Bilingual / translation only / off"),
          makeSelect(
            settings.mode,
            [
              { value: "bilingual", label: t3tbT("双语对照 (bilingual)", "Bilingual") },
              { value: "only", label: t3tbT("仅显示译文 (only)", "Translation only") },
              { value: "off", label: t3tbT("关闭 (off)", "Off") },
            ],
            (val) => updateSettings({ mode: val }),
          ),
        ),
        makeRow(
          t3tbT("双语顺序", "Bilingual Order"),
          t3tbT("原文与译文的上下排列顺序", "Order of original and translation"),
          makeSelect(
            settings.order,
            [
              { value: "original-first", label: t3tbT("原文在上，译文在下", "Original first") },
              { value: "translation-first", label: t3tbT("译文在上，原文在下", "Translation first") },
            ],
            (val) => updateSettings({ order: val }),
          ),
        ),
        makeRow(
          t3tbT("母语 / 目标语言", "Native / Target Language"),
          t3tbT("回复将翻译为此语言；发送时从此语言译为英文", "Target language for replies & source for prompts"),
          makeDraftInput({
            field: "targetLang",
            value: uiState.drafts.targetLang,
            placeholder: "Simplified Chinese",
            onInput: (v) => {
              uiState.drafts.targetLang = v;
            },
            onCommit: (v) => {
              const trimmed = String(v ?? "").trim() || DEFAULT_SETTINGS.targetLang;
              uiState.drafts.targetLang = trimmed;
              if (trimmed !== settings.targetLang) updateSettings({ targetLang: trimmed });
            },
          }),
        ),
        makeRow(
          t3tbT("发送前自动翻译（中 → 英）", "Translate prompts before sending"),
          t3tbT("点击发送或按 Enter 时自动将中文提示词译为英文发送", "Auto-translate non-English prompts to English"),
          makeSwitch(settings.translatePrompt, (checked) => updateSettings({ translatePrompt: checked }), "translatePrompt"),
        ),
        makeRow(
          t3tbT("回复自动翻译（英 → 中）", "Translate English replies"),
          t3tbT("检测到 Agent 英文回复后自动翻译展示（代码块原样保留）", "Auto-translate English replies while preserving code"),
          makeSwitch(settings.translateReply, (checked) => updateSettings({ translateReply: checked }), "translateReply"),
        ),
        makeRow(
          t3tbT("生效 Agent 范围", "Active Agents"),
          t3tbT("默认仅对 Claude 会话生效", "Defaults to Claude sessions only"),
          makeSelect(
            settings.driverScope,
            [
              { value: "claude", label: t3tbT("仅 Claude", "Claude only") },
              { value: "all", label: t3tbT("所有 Agent", "All agents") },
              { value: "custom", label: t3tbT("自定义勾选", "Custom list") },
            ],
            (val) => updateSettings({ driverScope: val }),
          ),
        ),
        settings.driverScope === "custom"
          ? makeRow(
              t3tbT("启用的 Driver", "Enabled Drivers"),
              "",
              el(
                "div",
                { className: "t3tb-driver-chips" },
                T3TB_KNOWN_DRIVERS.map((drv) =>
                  el("button", {
                    type: "button",
                    className: "t3tb-chip",
                    "data-active": String(settings.enabledDrivers.includes(drv)),
                    textContent: drv,
                    onClick: () => toggleDriver(drv),
                  }),
                ),
              ),
            )
          : null,
      ]);

      // Section 4: Advanced & Cache
      const advancedSection = makeSection(t3tbT("进阶与缓存", "Advanced & Cache"), [
        makeRow(
          t3tbT("关闭翻译模型深度思考", "Disable thinking for translation"),
          t3tbT("对 DeepSeek / GLM / 推理模型关闭思考以提速省费", "Faster & cheaper translation on reasoning models"),
          makeSwitch(settings.disableThinking, (checked) => updateSettings({ disableThinking: checked }), "disableThinking"),
        ),
        makeRow(
          t3tbT("跳过思考气泡", "Skip Thought bubbles"),
          t3tbT("仅翻译最终回复，不翻译推理过程", "Translate final replies only"),
          makeSwitch(settings.skipThoughtBubbles, (checked) => updateSettings({ skipThoughtBubbles: checked }), "skipThoughtBubbles"),
        ),
        makeRow(
          t3tbT("显示输入框快捷栏", "Show composer bar"),
          t3tbT("在输入框下方显示模式切换、当前模型与状态", "Show mode pill, active model, and status in composer"),
          makeSwitch(settings.showComposerBar, (checked) => updateSettings({ showComposerBar: checked }), "showComposerBar"),
        ),
        makeRow(
          t3tbT("通信通道", "Bridge Transport"),
          t3tbT("默认直接走 T3 原生内置引擎（无需外部守护进程）", "Uses T3 built-in main process engine by default (no daemon needed)"),
          makeSelect(
            settings.transportMode === "server" ? "ipc" : settings.transportMode,
            [
              { value: "auto", label: t3tbT("自动（推荐：内置引擎 → 本地 HTTP）", "Auto (Built-in IPC -> HTTP)") },
              { value: "ipc", label: t3tbT("仅内置引擎 (Electron IPC)", "Built-in IPC only") },
              { value: "http", label: t3tbT("仅外部 HTTP 桥接", "External HTTP bridge only") },
            ],
            (val) => updateSettings({ transportMode: val }),
          ),
        ),
        settings.transportMode === "http"
          ? makeRow(
              t3tbT("外部 HTTP 桥接地址", "External HTTP Bridge URL"),
              t3tbT("仅在使用独立守护进程时需要", "Only needed when running a standalone HTTP daemon"),
              makeDraftInput({
                field: "bridgeUrl",
                value: uiState.drafts.bridgeUrl,
                placeholder: T3TB_DEFAULT_BRIDGE_URL,
                onInput: (v) => {
                  uiState.drafts.bridgeUrl = v;
                },
                onCommit: (v) => {
                  const trimmed = (String(v ?? "").trim() || DEFAULT_SETTINGS.bridgeUrl).replace(/\/+$/, "");
                  uiState.drafts.bridgeUrl = trimmed;
                  if (trimmed !== settings.bridgeUrl) updateSettings({ bridgeUrl: trimmed });
                },
              }),
            )
          : null,
        makeRow(
          t3tbT("附加请求体 JSON（可选）", "Extra Request Body JSON"),
          t3tbT("例如 {\"temperature\": 0}", "Example: {\"temperature\": 0}"),
          makeDraftInput({
            field: "extraBodyJson",
            value: uiState.drafts.extraBodyJson,
            placeholder: '{"temperature": 0}',
            onInput: (v) => {
              uiState.drafts.extraBodyJson = v;
            },
            onCommit: (v) => {
              const trimmed = String(v ?? "").trim();
              if (trimmed) {
                try {
                  parseExtraBodyJson(trimmed);
                  uiState.extraBodyError = "";
                } catch (err) {
                  uiState.extraBodyError = formatBridgeError(err);
                  renderModalBody();
                  return;
                }
              } else {
                uiState.extraBodyError = "";
              }
              uiState.drafts.extraBodyJson = trimmed;
              if (trimmed !== settings.extraBodyJson) updateSettings({ extraBodyJson: trimmed });
            },
          }),
        ),
        uiState.extraBodyError
          ? el("div", { className: "t3tb-settings-err t3tb-modal-banner", textContent: uiState.extraBodyError })
          : null,
        makeRow(
          t3tbT("本地翻译缓存", "Translation Cache"),
          uiState.cacheInfo
            ? t3tbT(
                `已缓存回复 ${uiState.cacheInfo.replyEntries} 条、提示词映射 ${uiState.cacheInfo.promptEntries} 条`,
                `${uiState.cacheInfo.replyEntries} cached replies, ${uiState.cacheInfo.promptEntries} prompt pairs`,
              )
            : t3tbT("已翻译内容保存在 T3 本地 userData 目录", "Cached locally in T3 userData directory"),
          el("button", {
            type: "button",
            className: "t3tb-btn",
            textContent: t3tbT("清空缓存", "Clear Cache"),
            onClick: () => void runClearCache(),
          }),
        ),
        uiState.cacheNotice
          ? el("div", { className: "t3tb-settings-note t3tb-modal-banner", textContent: uiState.cacheNotice })
          : null,
      ]);

      modalBodyEl.textContent = "";
      modalBodyEl.appendChild(modelSection);
      modalBodyEl.appendChild(registrySection);
      modalBodyEl.appendChild(behaviorSection);
      modalBodyEl.appendChild(advancedSection);
      modalBodyEl.scrollTop = prevScrollTop;

      if (focusedField) {
        const nextFocus = modalBodyEl.querySelector(`[data-t3tb-field="${focusedField}"]`);
        if (nextFocus && typeof nextFocus.focus === "function") {
          nextFocus.focus({ preventScroll: true });
          if (selStart !== null && typeof nextFocus.setSelectionRange === "function") {
            try {
              nextFocus.setSelectionRange(selStart, selEnd ?? selStart);
            } catch {
              // Ignore on non-text inputs
            }
          }
        }
      }
    } finally {
      isRenderingModal = false;
      if (pendingRerender) {
        pendingRerender = false;
        renderModalBody();
      }
    }
  }

  function close() {
    isOpen = false;
    uiState.editor = null;
    uiState.confirmDeleteId = "";
    if (escHandler) {
      window.removeEventListener("keydown", escHandler, true);
      escHandler = null;
    }
    if (unsub) {
      unsub();
      unsub = null;
    }
    if (overlayEl) {
      overlayEl.remove();
      overlayEl = null;
      modalBodyEl = null;
    }
  }

  function open() {
    if (isOpen || !document.body) return;
    isOpen = true;
    const settings = getSettings();
    syncDraftsFromSettings(settings, { force: true });
    uiState.catalog = client.getCachedCatalog();
    uiState.extraBodyError = "";
    uiState.cacheNotice = "";
    uiState.providerBanner = { ok: null, message: "" };
    uiState.confirmDeleteId = "";
    uiState.editor = null;

    overlayEl = el("div", {
      className: "t3tb-modal-backdrop",
      "data-t3tb": "settings-modal",
      onClick: (e) => {
        if (e.target === overlayEl) close();
      },
    });

    const dialog = el("div", {
      className: "t3tb-modal",
      role: "dialog",
      "aria-modal": "true",
      "aria-label": t3tbT("双向翻译桥接设置", "Translate Bridge Settings"),
    });

    const header = el("div", { className: "t3tb-modal-header" }, [
      el("div", { className: "t3tb-modal-title-wrap" }, [
        el("h2", { className: "t3tb-modal-title", textContent: t3tbT("双向翻译桥接", "Translate Bridge") }),
        el("span", {
          className: "t3tb-modal-subtitle",
          textContent: t3tbT("T3 Code 原生内置 · 独立模型管理（支持自定义与 OMP 导入）", "Built-in to T3 Code · Self-managed providers & models (with optional OMP import)"),
        }),
      ]),
      el("button", {
        type: "button",
        className: "t3tb-modal-close",
        "aria-label": t3tbT("关闭", "Close"),
        textContent: "✕",
        onClick: () => close(),
      }),
    ]);

    modalBodyEl = el("div", { className: "t3tb-modal-body" });
    dialog.appendChild(header);
    dialog.appendChild(modalBodyEl);
    overlayEl.appendChild(dialog);
    document.body.appendChild(overlayEl);

    escHandler = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    };
    window.addEventListener("keydown", escHandler, true);

    unsub = subscribeSettings(() => {
      syncDraftsFromSettings(getSettings());
      renderModalBody();
      syncGeneralEntry();
    });

    renderModalBody();
    void refreshProviders();
    void refreshCacheStats();
  }

  // Inject a native-looking Settings -> General entry row alongside existing rows (e.g. quit-confirmation)
  function syncGeneralEntry() {
    const existing = document.getElementById("t3tb-settings-entry");
    const template = document.getElementById("terminal-close-confirmation");
    if (!template || !template.parentElement) {
      // Settings search filtered out confirmations or user navigated away from Settings -> General
      if (existing) existing.remove();
      return;
    }

    const settings = getSettings();
    if (settings.mode !== "off") rememberLastActiveMode(settings.mode);
    const cat = client.getCachedCatalog();
    const eff = resolveEffectiveModelSelection(settings, cat);
    const modelLabel =
      eff.providerId && eff.modelId
        ? `${eff.providerId}/${eff.modelId}`
        : settings.providerId && settings.modelId && !cat
          ? `${settings.providerId}/${settings.modelId}`
          : t3tbT("未配置模型", "No model");
    const titleText = t3tbT("双向翻译桥接", "Translate Bridge");
    const configBtnText = t3tbT("管理模型与规则", "Manage");
    const switchAria = t3tbT("双向翻译桥接开关", "Toggle Translate Bridge");
    const summaryText = t3tbT(
      `发送自动中→英、回复自动英→中（当前：${modeShortLabel(settings.mode)} · ${modelLabel}）`,
      `Auto-translate prompts & replies (Active: ${modeShortLabel(settings.mode)} · ${modelLabel})`,
    );

    if (existing) {
      const h3 = existing.querySelector("h3");
      if (h3 && h3.textContent !== titleText) h3.textContent = titleText;
      const p = existing.querySelector("p");
      if (p && p.textContent !== summaryText) p.textContent = summaryText;
      const cfgBtn = existing.querySelector('[data-t3tb-action="configure"]');
      if (cfgBtn && cfgBtn.textContent !== configBtnText) cfgBtn.textContent = configBtnText;
      const sw = existing.querySelector('[role="switch"]');
      if (sw) {
        const on = settings.mode !== "off";
        sw.setAttribute("aria-checked", on ? "true" : "false");
        sw.setAttribute("data-checked", on ? "true" : "false");
        sw.setAttribute("aria-label", switchAria);
      }
      return;
    }

    const anchor =
      document.getElementById("t3-bg-patch-launch-at-login") ||
      document.getElementById("t3-bg-patch-close-to-tray") ||
      document.getElementById("quit-confirmation") ||
      template;

    const row = template.cloneNode(true);
    for (const input of row.querySelectorAll("input")) input.remove();
    for (const node of [row, ...row.querySelectorAll("[id], [for], [aria-labelledby], [aria-describedby]")]) {
      for (const attr of ["id", "for", "aria-labelledby", "aria-describedby"]) {
        node.removeAttribute(attr);
      }
    }
    row.id = "t3tb-settings-entry";
    row.setAttribute("data-t3tb", "settings-entry");

    const heading = row.querySelector("h3");
    if (heading) {
      heading.textContent = titleText;
      if (heading.parentElement) {
        for (const slot of heading.parentElement.querySelectorAll(":scope > span")) {
          slot.replaceChildren();
        }
      }
    }
    const paragraph = row.querySelector("p");
    if (paragraph) paragraph.textContent = summaryText;

    const origSwitch = row.querySelector('[role="switch"]');
    const controlHost = origSwitch?.parentElement || row;
    if (origSwitch) origSwitch.remove();

    const controlsWrap = el("div", { className: "t3tb-general-controls" }, [
      el("button", {
        type: "button",
        className: "t3tb-btn",
        "data-t3tb-action": "configure",
        textContent: configBtnText,
        onClick: (e) => {
          e.preventDefault();
          e.stopPropagation();
          open();
        },
      }),
      makeSwitch(
        settings.mode !== "off",
        (checked) => {
          const cur = getSettings();
          if (!checked) {
            if (cur.mode !== "off") rememberLastActiveMode(cur.mode);
            updateSettings({ mode: "off" });
          } else {
            updateSettings({ mode: getLastActiveMode() });
          }
        },
        switchAria,
      ),
    ]);
    controlHost.appendChild(controlsWrap);
    anchor.after(row);
  }

  return {
    open,
    close,
    syncGeneralEntry,
    dispose() {
      close();
      const entry = document.getElementById("t3tb-settings-entry");
      if (entry) entry.remove();
    },
  };
}
