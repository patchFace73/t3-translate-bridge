// Message translation controller for t3-translate-bridge.
// Reads finalized message raw Markdown & streaming state directly from T3 Code's timeline row
// React Fiber (`row.message`, with DOM text fallback) and translates English replies into Chinese
// while annotating translated user prompts with their original Chinese.
// Aligned with T3 Code 0.1.17 ReadOnlyThreadTimeline:
// - Strictly selects `data-timeline-row-kind="message"` (never touches `assistant-meta` footer rows)
// - Targets `[data-thread-find-text="true"]` / `.chat-markdown` (never mutates inside Citation wrapper)
// - Re-translates cleanly when provider / model / targetLang changes in Settings.
// Bundled into standalone renderer IIFE. Do NOT use import/export.

function createMessagesController({
  client,
  getSettings,
  getChatContext,
  findComposer,
  openSettings,
  readRowMessage,
}) {
  const SETTLE_MS = 1200;
  const SCAN_THROTTLE_MS = 180;
  const MAX_REPLY_STATES = 300;
  const MAX_USER_LOOKUPS = 200;
  const USER_LOOKUP_RETRY_MS = 3000;
  const THINKING_LABEL_RE =
    /^(?:Thinking|생각\s*중|추론\s*중|思考中|正在思考|Thought|推理)/i;

  let disposed = false;
  let observer = null;
  let scanTimer = null;
  let activeThreadKey = null;

  const replyStates = new Map(); // msgKey -> state
  const userLookupCache = new Map(); // hash -> { original, english, pending, checkedAt }

  function buildModelSig(providerId, modelId, targetLang) {
    return `${providerId || ""}|${modelId || ""}|${targetLang || ""}`;
  }

  function effectiveModelPair(settings) {
    const s = normalizeSettings(settings);
    const catalog = client.getCachedCatalog?.() || null;
    const eff = resolveEffectiveModelSelection(s, catalog);
    return {
      providerId: eff.providerId,
      modelId: eff.modelId,
      targetLang: s.targetLang,
      isAutoUnresolved: eff.isAutoUnresolved,
    };
  }

  function modelSigOf(settings) {
    const m = effectiveModelPair(settings);
    return buildModelSig(m.providerId, m.modelId, m.targetLang);
  }

  function trimMap(map, maxSize, onDelete) {
    while (map.size > maxSize) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      const val = map.get(oldestKey);
      map.delete(oldestKey);
      onDelete?.(val);
    }
  }

  function isThinkingNode(el) {
    if (!el || !(el instanceof Element)) return false;
    if (el.closest("[data-t3x-tt]")) return true;
    const rowKind = (el.getAttribute("data-timeline-row-kind") || "").toLowerCase();
    if (rowKind === "thinking" || rowKind === "work" || rowKind === "work-live" || rowKind === "work-toggle") {
      return true;
    }
    const aria = (el.getAttribute("aria-label") || "").trim();
    if (THINKING_LABEL_RE.test(aria)) return true;
    const firstBtn = el.querySelector(':scope > div[role="button"][aria-controls]');
    if (firstBtn) {
      const t = (firstBtn.textContent || "").trim();
      if (THINKING_LABEL_RE.test(t)) return true;
    }
    return false;
  }

  function getMainChatRoot() {
    const composer = typeof findComposer === "function" ? findComposer() : null;
    if (composer) {
      const conv = composer.closest?.('[data-workspace-area="conversation"]');
      if (conv) return conv;
      let cur = composer.parentElement;
      while (cur && cur !== document.body) {
        if (cur.querySelector?.(".messages-timeline-scroll")) {
          return cur;
        }
        cur = cur.parentElement;
      }
    }
    return document.querySelector('[data-workspace-area="conversation"]') || document.querySelector("main") || document.body;
  }

  /**
   * Locate the exact prose container inside an Assistant message row in T3 0.1.17 (`k2`):
   * `[data-thread-find-text="true"]` wraps the citation provider + `.chat-markdown`.
   * We hide `[data-thread-find-text="true"]` (or `.chat-markdown`) in `only` mode and mount our card
   * as a direct child of the message row — NEVER inside the citation wrapper!
   */
  function findAssistantProseTarget(row) {
    if (!row || !(row instanceof Element)) return null;
    const findTextWrap = row.querySelector('[data-thread-find-text="true"]');
    if (findTextWrap && !findTextWrap.closest("[data-t3tb]") && !findTextWrap.closest("[data-t3x-tt]")) {
      return findTextWrap;
    }
    const chatMd = row.querySelector(".chat-markdown");
    if (chatMd && !chatMd.closest("[data-t3tb]") && !chatMd.closest("[data-t3x-tt]")) {
      return chatMd;
    }
    return null;
  }

  function findUserBubbleContainer(row) {
    if (!row || !(row instanceof Element)) return row;
    const body = row.querySelector("[data-user-message-body], .user-message-markdown");
    return body || row;
  }

  function extractCleanNodeText(node) {
    const clone = node.cloneNode(true);
    for (const injected of clone.querySelectorAll("[data-t3tb], [data-t3x-tt]")) {
      injected.remove();
    }
    const parts = [];
    const blockTags = new Set(["P", "DIV", "LI", "PRE", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6", "TR", "BR"]);
    const walk = (el) => {
      for (const child of el.childNodes) {
        if (child.nodeType === 3) {
          parts.push(child.nodeValue || "");
        } else if (child.nodeType === 1) {
          const tag = child.tagName;
          if (blockTags.has(tag)) parts.push("\n");
          walk(child);
          if (blockTags.has(tag)) parts.push("\n");
        }
      }
    };
    walk(clone);
    return parts.join("").trim();
  }

  /**
   * Strictly select actual message rows, explicitly excluding `assistant-meta` rows
   * (which share the exact same `data-message-id` in T3 0.1.17!).
   */
  function findMessageContainers(root, settings) {
    if (!root) return [];
    const results = [];
    const strictTimeline = root.querySelectorAll('[data-timeline-row-kind="message"][data-message-role]');
    const list =
      strictTimeline.length > 0
        ? [...strictTimeline]
        : [...root.querySelectorAll('[data-message-role="assistant"], [data-message-role="user"]')];

    for (const el of list) {
      const rowKind = el.getAttribute("data-timeline-row-kind");
      if (rowKind && rowKind !== "message") continue;
      if (el.closest("[data-side-chat-pane]")) continue;
      if (el.closest('[data-slot="composer-host"]')) continue;
      if (el.closest("[data-t3tb]")) continue;
      if (settings.skipThoughtBubbles && isThinkingNode(el)) continue;
      results.push(el);
    }
    return results;
  }

  function resolveCardHost(row, proseEl) {
    // In T3 0.1.17 `k2`, proseEl (`[data-thread-find-text="true"]`) lives inside
    // `<div class="relative min-w-0 px-1 py-0.5">` alongside the `<P2>` Copy/Model footer.
    // Appending our card to proseEl.parentElement keeps it outside the Citation wrapper AND
    // lets CSS order keep `<P2>` pinned at the very bottom in both original-first and translation-first!
    if (
      proseEl &&
      proseEl !== row &&
      proseEl.parentElement &&
      typeof row.contains === "function" &&
      row.contains(proseEl.parentElement)
    ) {
      return proseEl.parentElement;
    }
    return row;
  }

  function removeReplyCardFromRow(row, proseEl) {
    const cardHost = resolveCardHost(row, proseEl);
    for (const stale of row.querySelectorAll?.('[data-t3tb="reply-card"]') || []) {
      stale.remove();
    }
    const directCard =
      cardHost.querySelector?.(':scope > [data-t3tb="reply-card"]') ||
      row.querySelector?.(':scope > [data-t3tb="reply-card"]');
    if (directCard) directCard.remove();
    if (row.hasAttribute?.("data-t3tb-order-host")) row.removeAttribute("data-t3tb-order-host");
    if (cardHost.hasAttribute?.("data-t3tb-order-host")) cardHost.removeAttribute("data-t3tb-order-host");
    markSiblingOrderAroundProse(cardHost, proseEl, false);
    if (cardHost !== row) markSiblingOrderAroundProse(row, proseEl, false);
    setProseHidden(row, proseEl, false);
  }

  function removeUserNoteFromRow(row) {
    if (!row) return;
    const direct = row.querySelector?.(':scope > [data-t3tb="user-note"]');
    if (direct) direct.remove();
    for (const stale of row.querySelectorAll?.('[data-t3tb="user-note"]') || []) {
      stale.remove();
    }
  }

  function getOrCreateCard(row, proseEl, msgKey, order) {
    const host = resolveCardHost(row, proseEl);
    // Remove any card left on an alternate host (e.g. row vs k2 inner wrapper)
    if (host !== row) {
      const strayOnRow = row.querySelector?.(':scope > [data-t3tb="reply-card"]');
      if (strayOnRow) strayOnRow.remove();
      row.removeAttribute?.("data-t3tb-order-host");
      markSiblingOrderAroundProse(row, proseEl, false);
    }

    let card = host.querySelector?.(':scope > [data-t3tb="reply-card"]') || null;
    if (card && card.getAttribute("data-t3tb-msg-key") !== msgKey) {
      card.remove();
      card = null;
    }
    if (!card) {
      card = document.createElement("div");
      card.className = "t3tb-card";
      card.setAttribute("data-t3tb", "reply-card");
      card.setAttribute("data-t3tb-msg-key", msgKey);

      const header = document.createElement("div");
      header.className = "t3tb-card-header";

      const badge = document.createElement("span");
      badge.className = "t3tb-card-badge";
      header.appendChild(badge);

      const actions = document.createElement("span");
      actions.className = "t3tb-card-actions";

      const toggleBtn = document.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.className = "t3tb-card-action";
      toggleBtn.setAttribute("data-t3tb-action", "toggle");
      actions.appendChild(toggleBtn);

      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "t3tb-card-action";
      retryBtn.setAttribute("data-t3tb-action", "retry");
      actions.appendChild(retryBtn);

      const settingsBtn = document.createElement("button");
      settingsBtn.type = "button";
      settingsBtn.className = "t3tb-card-action";
      settingsBtn.setAttribute("data-t3tb-action", "settings");
      actions.appendChild(settingsBtn);

      header.appendChild(actions);

      const body = document.createElement("div");
      body.className = "t3tb-card-body";

      card.appendChild(header);
      card.appendChild(body);
      host.appendChild(card);
    }

    card.setAttribute("data-order", order);
    host.setAttribute("data-t3tb-order-host", order);
    return { card, host };
  }

  function setProseHidden(row, proseEl, hidden) {
    const want = Boolean(hidden);
    if (proseEl && proseEl !== row) {
      if (want) {
        if (!proseEl.classList?.contains?.("t3tb-hidden-original")) {
          proseEl.classList?.toggle("t3tb-hidden-original", true);
        }
      } else if (proseEl.classList?.contains?.("t3tb-hidden-original")) {
        proseEl.classList.remove("t3tb-hidden-original");
      }
      return;
    }
    for (const child of row.children || []) {
      if (child.hasAttribute?.("data-t3tb")) continue;
      if (child.tagName === "HEADER" || child.tagName === "BUTTON") continue;
      if (want) {
        child.classList?.toggle("t3tb-hidden-original", true);
      } else if (child.classList?.contains?.("t3tb-hidden-original")) {
        child.classList.remove("t3tb-hidden-original");
      }
    }
  }

  function markSiblingOrderAroundProse(host, proseEl, active) {
    // Tag direct host children preceding proseTopChild with `before-prose` (order: -2)
    // and following proseTopChild (e.g. `<P2>` copy/model/duration footer) with `after-prose` (order: 2),
    // so prose (0) & reply-card (-1 or 1) always sit above `<P2>` and below any preceding WorkLog!
    let proseTopChild = proseEl;
    while (proseTopChild && proseTopChild.parentElement && proseTopChild.parentElement !== host) {
      proseTopChild = proseTopChild.parentElement;
    }
    const valid = Boolean(active && proseTopChild && proseTopChild.parentElement === host);
    let seenProse = false;
    for (const child of host.children || []) {
      if (child.hasAttribute?.("data-t3tb")) continue;
      if (!valid) {
        if (child.hasAttribute?.("data-t3tb-before-prose")) child.removeAttribute("data-t3tb-before-prose");
        if (child.hasAttribute?.("data-t3tb-after-prose")) child.removeAttribute("data-t3tb-after-prose");
        continue;
      }
      if (child === proseTopChild) {
        seenProse = true;
        if (child.hasAttribute?.("data-t3tb-before-prose")) child.removeAttribute("data-t3tb-before-prose");
        if (child.hasAttribute?.("data-t3tb-after-prose")) child.removeAttribute("data-t3tb-after-prose");
      } else if (!seenProse) {
        if (child.getAttribute?.("data-t3tb-before-prose") !== "true") child.setAttribute?.("data-t3tb-before-prose", "true");
        if (child.hasAttribute?.("data-t3tb-after-prose")) child.removeAttribute("data-t3tb-after-prose");
      } else {
        if (child.hasAttribute?.("data-t3tb-before-prose")) child.removeAttribute("data-t3tb-before-prose");
        if (child.getAttribute?.("data-t3tb-after-prose") !== "true") child.setAttribute?.("data-t3tb-after-prose", "true");
      }
    }
  }

  function renderReplyCard(row, proseEl, msgKey, sourceText, state, settings) {
    // Avoid creating and immediately removing a throwaway card during SETTLE_MS wait window
    if (!state.loading && !state.error && !state.translation) {
      removeReplyCardFromRow(row, proseEl);
      return;
    }

    const { card, host } = getOrCreateCard(row, proseEl, msgKey, settings.order);
    markSiblingOrderAroundProse(host, proseEl, true);
    const badge = card.querySelector(".t3tb-card-badge");
    const toggleBtn = card.querySelector('[data-t3tb-action="toggle"]');
    const retryBtn = card.querySelector('[data-t3tb-action="retry"]');
    const settingsBtn = card.querySelector('[data-t3tb-action="settings"]');
    const body = card.querySelector(".t3tb-card-body");

    retryBtn.textContent = t3tbT("重译", "Retry");
    retryBtn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      void runReplyTranslation(msgKey, sourceText, { force: true });
    };

    settingsBtn.textContent = t3tbT("设置", "Settings");
    settingsBtn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      openSettings?.();
    };

    if (state.loading) {
      card.setAttribute("data-state", "loading");
      badge.textContent = t3tbT("正在翻译为中文…", "Translating…");
      toggleBtn.hidden = true;
      setProseHidden(row, proseEl, false);
      body.textContent = t3tbT("正在生成译文…", "Generating translation…");
      return;
    }

    if (state.error) {
      card.setAttribute("data-state", "error");
      badge.textContent = t3tbT("翻译失败", "Translation error");
      toggleBtn.hidden = true;
      setProseHidden(row, proseEl, false);
      body.textContent = "";
      const errDiv = document.createElement("div");
      errDiv.className = "t3tb-card-error";
      errDiv.textContent = state.error;
      body.appendChild(errDiv);
      return;
    }

    if (!state.translation) {
      removeReplyCardFromRow(row, proseEl);
      return;
    }

    card.setAttribute("data-state", "ready");
    const modelTag = state.providerId && state.modelId ? ` · ${state.providerId}/${state.modelId}` : "";
    badge.textContent = `${t3tbT("中文译文", "Translation")}${modelTag}`;

    const hideOriginal = settings.mode === "only" && state.showOriginalOverride !== true;
    setProseHidden(row, proseEl, hideOriginal);

    toggleBtn.hidden = false;
    toggleBtn.textContent = hideOriginal
      ? t3tbT("看原文", "Show original")
      : settings.mode === "only"
        ? t3tbT("仅看译文", "Translated only")
        : state.collapsed
          ? t3tbT("展开译文", "Show")
          : t3tbT("收起译文", "Hide");

    toggleBtn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (settings.mode === "only") {
        state.showOriginalOverride = !state.showOriginalOverride;
      } else {
        state.collapsed = !state.collapsed;
      }
      scheduleScan();
    };

    if (state.collapsed && settings.mode !== "only") {
      body.hidden = true;
      return;
    }
    body.hidden = false;
    const translatedMd = buildTranslatedOnlyMarkdown(sourceText, state.translation);
    renderMarkdownInto(body, translatedMd);
  }

  function touchReplyState(msgKey, sourceText) {
    let state = replyStates.get(msgKey);
    if (!state) {
      state = {
        sourceText,
        modelSig: "",
        autoModelPending: false,
        wasAuto: false,
        translation: null,
        providerId: "",
        modelId: "",
        loading: false,
        error: "",
        showOriginalOverride: false,
        collapsed: false,
        timer: null,
      };
    } else {
      replyStates.delete(msgKey);
    }
    replyStates.set(msgKey, state);
    trimMap(replyStates, MAX_REPLY_STATES, (old) => {
      if (old?.timer) clearTimeout(old.timer);
    });
    return state;
  }

  async function runReplyTranslation(msgKey, sourceText, { force = false } = {}) {
    if (disposed) return;
    const settings = getSettings();
    const ctx = getChatContext();
    if (!force && (ctx?.overlayActive === false || !settings.translateReply || !isDriverEnabled(ctx?.driver, settings))) {
      return;
    }
    const eff = effectiveModelPair(settings);
    const sig = buildModelSig(eff.providerId, eff.modelId, eff.targetLang);
    const state = touchReplyState(msgKey, sourceText);
    if (state.loading && state.modelSig === sig && !force) return;
    if (state.translation && state.sourceText === sourceText && state.modelSig === sig && !force) return;

    const startedAutoUnresolved = eff.isAutoUnresolved;
    state.sourceText = sourceText;
    state.modelSig = sig;
    state.autoModelPending = startedAutoUnresolved;
    state.wasAuto = startedAutoUnresolved;
    state.loading = true;
    state.error = "";
    scheduleScan();

    try {
      const res = await client.translateReply(sourceText, settings, { force });
      if (disposed) return;
      const hydratedSig =
        startedAutoUnresolved && res?.providerId
          ? buildModelSig(res.providerId, res.modelId || "", eff.targetLang)
          : sig;
      // Accept response if signature stayed unchanged OR coalesced during cold-start catalog warmup
      if (state.modelSig !== sig && state.modelSig !== hydratedSig) return;
      state.autoModelPending = false;
      state.loading = false;
      state.translation = res?.translation || null;
      state.providerId = res?.providerId || "";
      state.modelId = res?.modelId || "";
      state.error = "";
    } catch (err) {
      if (disposed || (state.modelSig !== sig && !startedAutoUnresolved)) return;
      state.autoModelPending = false;
      state.loading = false;
      state.error = formatBridgeError(err);
    }
    scheduleScan();
  }

  function scheduleReplyTranslation(msgKey, sourceText, immediate = false) {
    const settings = getSettings();
    const sig = modelSigOf(settings);
    const state = touchReplyState(msgKey, sourceText);
    if (state.translation && state.sourceText === sourceText && state.modelSig === sig) return;
    if (state.loading && state.sourceText === sourceText && state.modelSig === sig) return;
    if (state.timer) clearTimeout(state.timer);

    state.sourceText = sourceText;
    if (immediate) {
      state.timer = null;
      void runReplyTranslation(msgKey, sourceText);
      return;
    }
    state.timer = setTimeout(() => {
      state.timer = null;
      void runReplyTranslation(msgKey, sourceText);
    }, SETTLE_MS);
  }

  function renderUserNote(row, text, settings) {
    const id = hashText(text.trim());
    // LegendList DOM recycling safety: if this row previously held a DIFFERENT user message's note,
    // remove it immediately so untranslated/pending recycled rows never display stale Chinese notes!
    let existingNote = row.querySelector?.(':scope > [data-t3tb="user-note"]') || null;
    if (existingNote && existingNote.getAttribute("data-t3tb-user-hash") !== id) {
      existingNote.remove();
      existingNote = null;
    }

    const local = client.getPromptLocal(text);
    if (local) {
      userLookupCache.delete(id);
      userLookupCache.set(id, {
        original: local.original,
        english: local.english,
        pending: false,
        checkedAt: Date.now(),
      });
      trimMap(userLookupCache, MAX_USER_LOOKUPS);
    }
    let rec = userLookupCache.get(id);
    const shouldRetryMiss =
      rec &&
      !rec.pending &&
      !rec.original &&
      !rec.english &&
      Date.now() - (rec.checkedAt || 0) > USER_LOOKUP_RETRY_MS;

    if (!rec || shouldRetryMiss) {
      rec = { original: null, english: null, pending: true, checkedAt: Date.now() };
      userLookupCache.set(id, rec);
      trimMap(userLookupCache, MAX_USER_LOOKUPS);
      client
        .lookupPrompt(text)
        .then((res) => {
          rec.pending = false;
          rec.checkedAt = Date.now();
          rec.original = res?.original || null;
          rec.english = res?.english || null;
          if (rec.original || rec.english || row.querySelector?.(':scope > [data-t3tb="user-note"]')) {
            scheduleScan();
          }
        })
        .catch(() => {
          rec.pending = false;
          rec.checkedAt = Date.now();
        });
      return;
    }
    if (rec.pending) return;

    const noteText =
      rec.original && rec.original.trim() !== text.trim()
        ? `${t3tbT("原中文：", "Original: ")}${rec.original}`
        : rec.english && rec.english.trim() !== text.trim()
          ? `↳ EN: ${rec.english}`
          : "";

    let note = existingNote || row.querySelector?.(':scope > [data-t3tb="user-note"]') || null;
    if (!noteText || settings.mode === "off") {
      if (note) note.remove();
      return;
    }
    if (!note) {
      note = document.createElement("div");
      note.className = "t3tb-user-note";
      note.setAttribute("data-t3tb", "user-note");
      row.appendChild(note);
    }
    note.setAttribute("data-t3tb-user-hash", id);
    if (note.textContent !== noteText) {
      note.textContent = noteText;
    }
  }

  function cleanupInjectedDom() {
    if (typeof document === "undefined") return;
    for (const hostEl of document.querySelectorAll("[data-t3tb-order-host]")) {
      hostEl.removeAttribute("data-t3tb-order-host");
    }
    for (const beforeEl of document.querySelectorAll("[data-t3tb-before-prose]")) {
      beforeEl.removeAttribute("data-t3tb-before-prose");
    }
    for (const afterEl of document.querySelectorAll("[data-t3tb-after-prose]")) {
      afterEl.removeAttribute("data-t3tb-after-prose");
    }
    for (const hiddenEl of document.querySelectorAll(".t3tb-hidden-original")) {
      hiddenEl.classList.remove("t3tb-hidden-original");
    }
    for (const el of document.querySelectorAll("[data-t3tb='reply-card'], [data-t3tb='user-note']")) {
      el.remove();
    }
  }

  function scan() {
    if (disposed || typeof document === "undefined") return;
    const settings = getSettings();
    const ctx = getChatContext();
    const active = ctx?.overlayActive !== false && isDriverEnabled(ctx?.driver, settings);

    if (!active || settings.mode === "off") {
      cleanupInjectedDom();
      return;
    }

    const currentSig = modelSigOf(settings);
    const threadMessages = Array.isArray(ctx?.messages) ? ctx.messages : [];
    const assistantById = new Map();
    const assistantByNorm = new Map();
    const userById = new Map();
    const userByNorm = new Map();

    // Build O(1) lookup indexes only — do NOT trigger translations for offscreen history messages!
    for (const m of threadMessages) {
      const text = typeof m?.text === "string" ? m.text.trim() : "";
      if (!text) continue;
      const norm = normalizeForMatch(text);
      if (m.role === "assistant") {
        if (m.id) assistantById.set(m.id, m);
        if (norm) assistantByNorm.set(norm, m);
      } else if (m.role === "user") {
        if (m.id) userById.set(m.id, m);
        if (norm) userByNorm.set(norm, m);
      }
    }

    const root = getMainChatRoot();
    const nodes = findMessageContainers(root, settings);
    // Walk bottom-to-top so visible latest replies at the bottom get queued first
    for (let idx = nodes.length - 1; idx >= 0; idx -= 1) {
      const el = nodes[idx];
      const msgId = el.getAttribute("data-message-id") || "";
      const roleAttr = (el.getAttribute("data-message-role") || "").toLowerCase();

      if (roleAttr === "user") {
        // Fast O(1) path: read exact raw text from React Fiber row.message (or threadState index) without DOM clone
        const fiberMsg = typeof readRowMessage === "function" ? readRowMessage(el) : null;
        if (fiberMsg?.isAutomatedOrLinked) {
          removeUserNoteFromRow(el);
          continue;
        }
        let matchedUser =
          (fiberMsg && fiberMsg.role === "user" && fiberMsg.text ? fiberMsg : null) ||
          (msgId ? userById.get(msgId) || null : null);
        let userText = matchedUser?.text || "";
        if (!userText) {
          const userBody = findUserBubbleContainer(el);
          const rawUserText = extractCleanNodeText(userBody);
          if (!rawUserText) {
            removeUserNoteFromRow(el);
            continue;
          }
          const norm = normalizeForMatch(rawUserText);
          matchedUser = (norm && userByNorm.get(norm)) || null;
          userText = matchedUser?.text || rawUserText;
        }
        if (userText.length > 8000) {
          removeUserNoteFromRow(el);
          continue;
        }
        renderUserNote(el, userText, settings);
        continue;
      }

      if (roleAttr !== "assistant") continue;

      const proseEl = findAssistantProseTarget(el);
      if (!settings.translateReply) {
        removeReplyCardFromRow(el, proseEl);
        continue;
      }
      // Fast O(1) path: read exact raw Markdown & streaming flag directly from React Fiber row.message
      const fiberMsg = typeof readRowMessage === "function" ? readRowMessage(el) : null;
      let matchedAssistant =
        (fiberMsg && fiberMsg.role === "assistant" ? fiberMsg : null) ||
        (msgId ? assistantById.get(msgId) || null : null);
      let rawDomText = "";
      if (!matchedAssistant) {
        rawDomText = extractCleanNodeText(proseEl || el);
        if (!rawDomText) {
          removeReplyCardFromRow(el, proseEl);
          continue;
        }
        const norm = normalizeForMatch(rawDomText);
        matchedAssistant = (norm && assistantByNorm.get(norm)) || null;
      }

      if (matchedAssistant?.streaming === true) {
        // LegendList DOM recycling safety: if this DOM row previously displayed a finished message's
        // translation card (or `.t3tb-hidden-original` in `only` mode), strip it immediately so the
        // live streaming reply is never hidden or paired with a stale translation!
        removeReplyCardFromRow(el, proseEl);
        continue;
      }

      const sourceText = matchedAssistant?.text
        ? matchedAssistant.text
        : !Boolean((proseEl || el).querySelector("pre"))
          ? rawDomText
          : "";

      if (!sourceText || !shouldTranslateReply(sourceText, settings)) {
        removeReplyCardFromRow(el, proseEl);
        continue;
      }

      const msgKey = matchedAssistant?.id || msgId || `a:${hashText(sourceText)}`;
      let state = replyStates.get(msgKey);
      // Cold-start OMP catalog warmup coalescing: if an auto-model request is already in-flight or
      // resolved for the exact same default model, adopt the hydrated signature without re-firing IPC!
      if (state && state.sourceText === sourceText && state.modelSig !== currentSig) {
        const normS = normalizeSettings(settings);
        const resolvedPairSig =
          state.wasAuto &&
          state.providerId &&
          buildModelSig(state.providerId, state.modelId || "", normS.targetLang);
        if ((state.loading && state.autoModelPending) || (resolvedPairSig && resolvedPairSig === currentSig)) {
          state.modelSig = currentSig;
          state.autoModelPending = false;
          state.wasAuto = false;
        }
      }
      if (!state || state.modelSig !== currentSig || state.sourceText !== sourceText) {
        scheduleReplyTranslation(msgKey, sourceText, !ctx?.working);
        state = replyStates.get(msgKey);
      }
      if (state) {
        renderReplyCard(el, proseEl, msgKey, sourceText, state, settings);
      }
    }
  }

  function scheduleScan() {
    if (disposed || scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scan();
    }, SCAN_THROTTLE_MS);
  }

  function isIgnoredMutationTarget(node) {
    const el = node instanceof Element ? node : node?.parentElement;
    if (!el) return false;
    return Boolean(
      el.closest(
        '[data-t3tb], [data-t3x-tt], [data-slot="composer-host"], [data-slot="sidebar"], [data-side-chat-pane], .xterm',
      ),
    );
  }

  function startObserver() {
    if (observer || typeof MutationObserver === "undefined" || !document.body) return;
    observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (isIgnoredMutationTarget(m.target)) continue;
        scheduleScan();
        return;
      }
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["data-message-id", "data-timeline-row-id", "data-timeline-row-kind"],
    });
  }

  startObserver();

  return {
    onThreadChange(nextThreadKey) {
      if (nextThreadKey === activeThreadKey) return;
      activeThreadKey = nextThreadKey;
      for (const state of replyStates.values()) {
        if (state.timer) {
          clearTimeout(state.timer);
          state.timer = null;
        }
      }
    },
    sync() {
      startObserver();
      scheduleScan();
    },
    clearCacheState() {
      userLookupCache.clear();
      for (const [k, st] of replyStates.entries()) {
        if (!st.loading && !st.translation) {
          if (st.timer) clearTimeout(st.timer);
          replyStates.delete(k);
        }
      }
    },
    dispose() {
      disposed = true;
      if (scanTimer) {
        clearTimeout(scanTimer);
        scanTimer = null;
      }
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      for (const state of replyStates.values()) {
        if (state.timer) clearTimeout(state.timer);
      }
      replyStates.clear();
      userLookupCache.clear();
      cleanupInjectedDom();
    },
  };
}
