// Native T3 Code renderer entrypoint for t3-translate-bridge.
// Injected directly into T3 Code's BrowserWindow by main-hook.cjs (zero t3code-extensions!).
// Reads active driver / working / threadKey / raw message Markdown directly from T3 Code's
// React Fiber tree with graceful DOM fallbacks.
// Bundled into dist/native/renderer-bundle.js. Do NOT use import/export.

function startNativeTranslateBridge(injectedCssText) {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  // Never run in non-T3-app windows (e.g. localhost preview popups, PiP, OAuth, helper dialogs without preload.cjs)
  const isDomElement = (v) =>
    typeof Element !== "undefined" && typeof Element === "function" && Element !== Object && v instanceof Element;
  const hasNativeIpcBridge =
    Boolean(window.__t3tbBridge) &&
    typeof window.__t3tbBridge === "object" &&
    !isDomElement(window.__t3tbBridge) &&
    typeof window.__t3tbBridge.call === "function";
  const hasT3DesktopBridge =
    Boolean(window.desktopBridge) &&
    typeof window.desktopBridge === "object" &&
    !isDomElement(window.desktopBridge) &&
    !Array.isArray(window.desktopBridge) &&
    !("nodeType" in window.desktopBridge) &&
    (typeof window.desktopBridge.getWsUrl === "function" ||
      typeof window.desktopBridge.getAppBranding === "function" ||
      typeof window.desktopBridge.pickFolder === "function");
  if (!hasNativeIpcBridge && !hasT3DesktopBridge) return;
  if (typeof window.__t3tbDispose === "function") {
    try {
      window.__t3tbDispose();
    } catch {
      // Ignore cleanup error from previous injection
    }
  }

  // 1. Mount/update stylesheet idempotently
  let styleEl = document.getElementById("t3tb-styles");
  if (!styleEl) {
    styleEl = document.createElement("style");
    styleEl.id = "t3tb-styles";
    (document.head || document.documentElement).appendChild(styleEl);
  }
  if (typeof injectedCssText === "string" && styleEl.textContent !== injectedCssText) {
    styleEl.textContent = injectedCssText;
  }

  // 2. LocalStorage settings store with reactive listeners + cross-window sync
  const STORAGE_KEY = "t3tb:settings:v1";
  const settingsListeners = new Set();

  function getBridgeSettings() {
    try {
      const raw = window.localStorage?.getItem?.(STORAGE_KEY);
      if (raw) return normalizeSettings(JSON.parse(raw));
    } catch {
      // Fall back to defaults
    }
    return normalizeSettings(DEFAULT_SETTINGS);
  }

  function notifySettings() {
    for (const fn of settingsListeners) {
      try {
        fn();
      } catch {
        // Keep other listeners running
      }
    }
  }

  function updateBridgeSettings(patch) {
    const next = normalizeSettings({ ...getBridgeSettings(), ...(patch || {}) });
    try {
      window.localStorage?.setItem?.(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore quota errors
    }
    notifySettings();
    return next;
  }

  function subscribeSettings(fn) {
    settingsListeners.add(fn);
    return () => settingsListeners.delete(fn);
  }

  function onWindowStorage(e) {
    if (e.key === STORAGE_KEY) notifySettings();
  }
  window.addEventListener("storage", onWindowStorage);

  // 3. Native DOM & React 19 Fiber introspection (aligned with T3 Code 0.1.17 / React 19.3.0)
  // Resolve the currently committed Fiber across React's double-buffered (fiber <-> fiber.alternate) tree,
  // matching React 19.3.0's getNearestMountedFiber + findCurrentFiberUsingSlowPath 1:1.
  function getNearestMountedFiber(fiber) {
    let node = fiber;
    let nearestMounted = fiber;
    if (!fiber.alternate) {
      let nextNode = node;
      for (let i = 0; nextNode && !nextNode.alternate && i < 256; i += 1) {
        node = nextNode;
        // React 19 Placement (2) | Hydrating (4096) === 4098: unmounted/in-progress child
        if (typeof node.flags === "number" && (node.flags & 4098) !== 0) {
          nearestMounted = node.return;
        }
        nextNode = node.return;
      }
    }
    for (let i = 0; node && node.return && i < 256; i += 1) {
      node = node.return;
    }
    return node?.tag === 3 ? nearestMounted : null;
  }

  function resolveCurrentFiber(fiber) {
    if (!fiber || typeof fiber !== "object") return null;
    const alt = fiber.alternate;
    if (!alt) {
      const nearest = getNearestMountedFiber(fiber);
      if (nearest === null) {
        let root = fiber;
        for (let i = 0; root && root.return && i < 256; i += 1) root = root.return;
        if (root?.tag === 3) {
          return null;
        }
        return fiber;
      }
      return nearest === fiber ? fiber : null;
    }

    let n = fiber;
    let r = alt;
    for (let depth = 0; depth < 256; depth += 1) {
      const a = n.return;
      if (!a) break;
      const s = a.alternate;
      if (!s) {
        // React 19.3.0: keep n & r synchronized at a.return (never cross-assign n = r.return!)
        const nextParent = a.return;
        if (nextParent) {
          r = nextParent;
          n = r;
          continue;
        }
        break;
      }
      if (a.child === s.child) {
        for (let ch = a.child; ch; ch = ch.sibling) {
          if (ch === n) return fiber;
          if (ch === r) return alt;
        }
        return fiber;
      }
      if (n.return !== r?.return) {
        n = a;
        r = s;
      } else {
        let matched = false;
        for (let ch = a.child; ch; ch = ch.sibling) {
          if (ch === n) {
            matched = true;
            n = a;
            r = s;
            break;
          }
          if (ch === r) {
            matched = true;
            r = a;
            n = s;
            break;
          }
        }
        if (!matched) {
          for (let ch = s.child; ch; ch = ch.sibling) {
            if (ch === n) {
              matched = true;
              n = s;
              r = a;
              break;
            }
            if (ch === r) {
              matched = true;
              r = s;
              n = a;
              break;
            }
          }
          if (!matched) return fiber;
        }
      }
    }
    if (n?.tag === 3 && n.stateNode?.current) {
      return n.stateNode.current === n ? fiber : alt;
    }
    return fiber;
  }

  function getReactFiber(el) {
    if (!el || typeof el !== "object") return null;
    for (const key of Object.keys(el)) {
      if (key.startsWith("__reactFiber$") || key.startsWith("__reactInternalInstance$")) {
        return resolveCurrentFiber(el[key]) || el[key];
      }
    }
    return null;
  }

  function findMainComposer() {
    // 1. Normal active & draft threads: <form data-chat-composer-form="true">
    const forms = document.querySelectorAll('form[data-chat-composer-form="true"]');
    for (const form of forms) {
      if (!form.closest("[data-side-chat-pane]")) return form;
    }
    // 2. Read-only Subagent view (`Rd === true`): <form> is absent, `[data-chat-composer-stack="true"]`
    //    carries `pointer-events-auto` & `--chat-content-max-width` inside the `pointer-events-none` overlay!
    const stacks = document.querySelectorAll('[data-chat-composer-stack="true"]');
    for (const stack of stacks) {
      if (!stack.closest("[data-side-chat-pane]")) return stack;
    }
    const overlays = document.querySelectorAll('[data-chat-composer-overlay="true"]');
    for (const el of overlays) {
      if (!el.closest("[data-side-chat-pane]")) return el;
    }
    const hosts = document.querySelectorAll('[data-slot="composer-host"]');
    for (const el of hosts) {
      if (!el.closest("[data-side-chat-pane]")) return el.closest("form") || el;
    }
    return null;
  }

  function collectNonBridgeText(root) {
    if (!root) return "";
    if (typeof root.cloneNode === "function") {
      try {
        const clone = root.cloneNode(true);
        for (const own of clone.querySelectorAll?.("[data-t3tb]") || []) own.remove();
        return String(clone.textContent || "");
      } catch {
        // Fall through
      }
    }
    return String(root.textContent || "");
  }

  function inferDriverFromComposerDom(composer) {
    if (!composer) return null;
    const controls = [
      ...(composer.querySelectorAll?.(
        '[data-chat-composer-controls="footer"], [data-chat-composer-footer="true"], [data-chat-composer-resting-controls="true"]',
      ) || []),
    ];
    const visibleControl =
      controls.find((el) => !el.hasAttribute?.("inert") && el.getAttribute?.("aria-hidden") !== "true") ||
      controls[0] ||
      null;
    const text = collectNonBridgeText(visibleControl || composer).toLowerCase();
    if (/\b(?:claude|sonnet|opus|haiku)\b/.test(text)) return "claude";
    if (/\b(?:codex|gpt-\d|o[134]-?mini|\bo3\b|\bo4\b)\b/.test(text)) return "codex";
    if (/\b(?:antigravity|gemini)\b/.test(text)) return "antigravity";
    if (/\bopencode\b/.test(text)) return "opencode";
    if (/\bcursor\b/.test(text)) return "cursor";
    if (/\bgrok\b/.test(text)) return "grok";
    return null;
  }

  /**
   * Read the live resolved composer model selection directly from T3 0.1.17's `<eM>` child Fiber
   * inside `[data-chat-composer-controls="footer"]` or `[data-chat-composer-resting-controls="true"]`.
   * `_M`'s outer props do not contain draft Zustand selections (`Kk(gi)` computes `selectedProvider`
   * internally and passes it down to `<eM>`), so reading `<eM>` gives the authoritative live driver
   * for new draft threads, project-default overrides, and mid-thread provider handoffs.
   */
  function readLiveComposerModelFiber(composer) {
    if (!composer || typeof composer.querySelectorAll !== "function") return null;
    const hosts = [
      ...composer.querySelectorAll(
        '[data-chat-composer-controls="footer"], [data-chat-composer-resting-controls="true"]',
      ),
    ];
    // Prefer visible (non-inert / non-aria-hidden) controls host first
    hosts.sort((a, b) => {
      const aHidden = a.hasAttribute?.("inert") || a.getAttribute?.("aria-hidden") === "true" ? 1 : 0;
      const bHidden = b.hasAttribute?.("inert") || b.getAttribute?.("aria-hidden") === "true" ? 1 : 0;
      return aHidden - bHidden;
    });

    for (const host of hosts) {
      const start = getReactFiber(host);
      if (!start) continue;
      // Bounded BFS down child/sibling fibers (depth <= 6, max 32 nodes) to locate `<eM>`
      const queue = [{ node: start.child, depth: 0 }];
      let visited = 0;
      while (queue.length > 0 && visited < 32) {
        const { node, depth } = queue.shift();
        if (!node || depth > 6) continue;
        visited += 1;
        const mp = node.memoizedProps;
        if (
          mp &&
          typeof mp === "object" &&
          ("selectedProvider" in mp || "selectedModelSelection" in mp || "selectedInstanceId" in mp)
        ) {
          return {
            selectedProvider: typeof mp.selectedProvider === "string" && mp.selectedProvider ? mp.selectedProvider : null,
            selectedInstanceId:
              typeof mp.selectedInstanceId === "string" && mp.selectedInstanceId ? mp.selectedInstanceId : null,
            selectedModel: typeof mp.selectedModel === "string" && mp.selectedModel ? mp.selectedModel : null,
            selectedModelSelection:
              mp.selectedModelSelection && typeof mp.selectedModelSelection === "object"
                ? mp.selectedModelSelection
                : null,
          };
        }
        if (node.child) queue.push({ node: node.child, depth: depth + 1 });
        if (node.sibling) queue.push({ node: node.sibling, depth });
      }
    }

    // Fallback for read-only Subagent thread view (`<QN provider={ac} modelLabel={Gd} status={ii} />`
    // rendered inside `[data-chat-composer-stack="true"]` when `<form>` is not mounted)
    const stackStart = getReactFiber(composer);
    if (stackStart) {
      const queue = [{ node: stackStart.child, depth: 0 }];
      let visited = 0;
      while (queue.length > 0 && visited < 48) {
        const { node, depth } = queue.shift();
        if (!node || depth > 8) continue;
        visited += 1;
        const mp = node.memoizedProps;
        if (mp && typeof mp === "object" && "modelLabel" in mp && ("provider" in mp || "onOpenParent" in mp)) {
          const prov = mp.provider;
          const rawProv =
            (prov && typeof prov === "object" ? prov.driverKind || prov.driver || null : null) ||
            (typeof prov === "string" ? prov : null);
          return {
            selectedProvider: typeof rawProv === "string" && rawProv ? rawProv : null,
            selectedInstanceId:
              prov && typeof prov === "object" && typeof prov.instanceId === "string" ? prov.instanceId : null,
            selectedModel: typeof mp.modelLabel === "string" && mp.modelLabel ? mp.modelLabel : null,
            selectedModelSelection: null,
            subagentStatus: typeof mp.status === "string" ? mp.status.toLowerCase() : "",
            isSubagentView: true,
          };
        }
        if (node.child) queue.push({ node: node.child, depth: depth + 1 });
        if (node.sibling) queue.push({ node: node.sibling, depth });
      }
    }
    return null;
  }

  function inferWorkingFromComposerDom(composer) {
    if (!composer) return false;
    const buttons = composer.querySelectorAll("button");
    for (const btn of buttons) {
      if (btn.closest("[data-t3tb]")) continue;
      const label = (
        btn.getAttribute("aria-label") ||
        btn.getAttribute("title") ||
        btn.textContent ||
        ""
      ).trim();
      if (/^(?:stop|interrupt|cancel)\b|停止|中断/i.test(label)) return true;
    }
    return false;
  }

  function readLocationThreadKey() {
    if (typeof window === "undefined" || !window.location) return null;
    const loc = `${window.location.pathname || ""}${window.location.search || ""}${window.location.hash || ""}`;
    return loc || null;
  }

  function findComposerFormNode(composer) {
    return (
      (composer?.matches?.('form[data-chat-composer-form="true"]') ? composer : null) ||
      composer?.querySelector?.('form[data-chat-composer-form="true"]') ||
      composer?.closest?.('form[data-chat-composer-form="true"]') ||
      composer
    );
  }

  function captureOriginSend(composer, sendIntent) {
    if (!composer || sendIntent?.isAlternateSend) return null;
    const form = findComposerFormNode(composer);
    let fiber = getReactFiber(form);
    let props = null;
    for (let depth = 0; fiber && depth < 40; depth += 1) {
      const mp = fiber.memoizedProps;
      if (mp && typeof mp === "object" && typeof mp.captureDetachedSend === "function") {
        props = mp;
        break;
      }
      fiber = fiber.return;
    }
    if (!props) return null;
    if (props.canOperateThread === false || props.isSendBusy === true) return null;
    if (Array.isArray(props.pendingUserInputs) && props.pendingUserInputs.length > 0) return null;
    if (props.activePendingApproval || (Array.isArray(props.pendingApprovals) && props.pendingApprovals.length > 0)) {
      return null;
    }
    if (props.editingQueuedAttachments != null) return null;
    if (typeof props.sendDisabledReason === "string" && props.sendDisabledReason) return null;

    const compInst = props.composerRef?.current;
    if (!compInst || typeof compInst.getSendContext !== "function") return null;
    if (typeof compInst.hasPendingAttachments === "function" && compInst.hasPendingAttachments() === true) {
      return null;
    }

    try {
      const sendFn = props.captureDetachedSend();
      const rawCtx = compInst.getSendContext();
      if (typeof sendFn !== "function" || !rawCtx || typeof rawCtx !== "object") return null;
      if (rawCtx.providerAvailable === false || rawCtx.answeringPendingUserInput) return null;

      const phase = typeof props.phase === "string" ? props.phase.toLowerCase() : "";
      const running = phase === "running" || phase === "connecting";
      let dispatchMode = "auto";
      if (running) {
        if (props.canSteer === false) {
          dispatchMode = "queue";
        } else {
          dispatchMode = props.settings?.followUpBehavior === "queue" ? "queue" : "steer";
        }
      }

      const cloneArr = (v) => (Array.isArray(v) ? [...v] : v);
      const snapshotCtx = {
        ...rawCtx,
        images: cloneArr(rawCtx.images),
        files: cloneArr(rawCtx.files),
        terminalContexts: cloneArr(rawCtx.terminalContexts),
        previewAnnotations: cloneArr(rawCtx.previewAnnotations),
        reviewComments: cloneArr(rawCtx.reviewComments),
        threadContexts: cloneArr(rawCtx.threadContexts),
        environmentContexts: cloneArr(rawCtx.environmentContexts),
        shownPendingApprovalIds: cloneArr(rawCtx.shownPendingApprovalIds),
      };

      return {
        send: (finalPrompt) =>
          sendFn(undefined, dispatchMode, "foreground", undefined, {
            prompt: finalPrompt,
            sendContext: {
              ...snapshotCtx,
              prompt: finalPrompt,
            },
          }),
      };
    } catch {
      return null;
    }
  }

  function readFiberChatContext(composer) {
    const form = findComposerFormNode(composer);
    let fiber = getReactFiber(form);
    let props = null;
    let threadProps = null;

    for (let depth = 0; fiber && depth < 40; depth += 1) {
      const mp = fiber.memoizedProps;
      if (mp && typeof mp === "object") {
        if (
          !props &&
          ("providerStatuses" in mp ||
            "activeThreadModelSelection" in mp ||
            "reportedModelSelection" in mp ||
            "lockedProvider" in mp)
        ) {
          props = mp;
        }
        if (
          !threadProps &&
          (mp.activeThreadId ||
            mp.routeThreadRef?.threadId ||
            mp.threadRef?.threadId ||
            mp.draftId ||
            mp.activeThreadKey ||
            mp.routeThreadKey ||
            mp.composerDraftTarget ||
            typeof mp.composerRef?.current?.getAttachmentTargetKey === "function")
        ) {
          threadProps = mp;
        }
        if (props && threadProps) break;
      }
      fiber = fiber.return;
    }

    const tp = threadProps || props;
    let targetKey = null;
    try {
      const rawTargetKey = tp?.composerRef?.current?.getAttachmentTargetKey?.();
      if (typeof rawTargetKey === "string" && rawTargetKey) targetKey = rawTargetKey;
    } catch {
      // Ignore
    }

    const envId =
      tp?.environmentId ||
      tp?.routeThreadRef?.environmentId ||
      tp?.threadRef?.environmentId ||
      props?.environmentId ||
      props?.routeThreadRef?.environmentId ||
      null;
    const threadId =
      tp?.activeThreadId ||
      tp?.routeThreadRef?.threadId ||
      tp?.threadRef?.threadId ||
      tp?.draftId ||
      props?.activeThreadId ||
      props?.routeThreadRef?.threadId ||
      props?.draftId ||
      null;
    const draftId = typeof tp?.draftId === "string" && tp.draftId ? tp.draftId : null;
    const routeThreadKey =
      (typeof tp?.routeThreadKey === "string" && tp.routeThreadKey) ||
      (typeof tp?.activeThreadKey === "string" && tp.activeThreadKey) ||
      null;
    const threadKey =
      targetKey ||
      routeThreadKey ||
      (draftId ? (envId ? `draft:${envId}:${draftId}` : `draft:${draftId}`) : null) ||
      (envId && threadId ? `${envId}:${threadId}` : threadId ? `thread:${threadId}` : null) ||
      readLocationThreadKey();

    const liveModel = readLiveComposerModelFiber(form || composer);

    const selected =
      liveModel?.selectedModelSelection ||
      props?.activeThreadModelSelection ||
      props?.reportedModelSelection ||
      props?.activeThread?.modelSelection ||
      props?.activeProjectDefaultModelSelection ||
      null;

    let rawDriver = liveModel?.selectedProvider || null;
    const lookupInstanceId = liveModel?.selectedInstanceId || selected?.instanceId || null;
    if (!rawDriver && lookupInstanceId && Array.isArray(props?.providerStatuses)) {
      const matchedProv = props.providerStatuses.find((p) => p?.instanceId === lookupInstanceId);
      if (matchedProv?.driver) rawDriver = matchedProv.driver;
      else if (matchedProv?.driverKind) rawDriver = matchedProv.driverKind;
    }
    if (!rawDriver && typeof props?.lockedProvider === "string" && props.lockedProvider) {
      rawDriver = props.lockedProvider;
    }
    if (!rawDriver && typeof selected?.driver === "string" && selected.driver) {
      rawDriver = selected.driver;
    }
    if (!rawDriver && typeof selected?.provider === "string" && selected.provider) {
      rawDriver = selected.provider;
    }
    if (!rawDriver && typeof props?.activeThread?.driver === "string" && props.activeThread.driver) {
      rawDriver = props.activeThread.driver;
    }
    if (!rawDriver) {
      rawDriver = inferDriverFromComposerDom(composer);
    }

    const driver = normalizeDriverName(rawDriver) || null;
    const model = liveModel?.selectedModel || (typeof selected?.model === "string" ? selected.model : null);
    const phase =
      (typeof props?.phase === "string" && props.phase.toLowerCase()) ||
      liveModel?.subagentStatus ||
      "";
    const working =
      props || liveModel?.isSubagentView
        ? Boolean(
            props?.canInterrupt ||
              props?.isSendBusy ||
              (phase && phase !== "idle" && phase !== "ready" && phase !== "completed" && phase !== "failed" && phase !== "cancelled" && phase !== "interrupted"),
          )
        : inferWorkingFromComposerDom(composer);
    const sendShortcut =
      typeof props?.settings?.sendShortcut === "string" && props.settings.sendShortcut
        ? props.settings.sendShortcut
        : "enter";

    return {
      overlayActive: Boolean(composer),
      environmentId: envId,
      threadId,
      threadKey,
      isExistingThread: Boolean(props?.activeThreadId),
      sendShortcut,
      driver,
      providerInstanceId: lookupInstanceId,
      model,
      working,
      runStatus: phase || null,
      messages: [],
      send: null,
    };
  }

  function extractRowFromFiber(fiber) {
    const row = fiber?.memoizedProps?.row;
    if (row && typeof row === "object" && row.kind === "message" && row.message && typeof row.message === "object") {
      return {
        id: typeof row.message.id === "string" ? row.message.id : "",
        role: typeof row.message.role === "string" ? row.message.role : "",
        text: typeof row.message.text === "string" ? row.message.text : "",
        streaming: Boolean(row.message.streaming),
        isAutomatedOrLinked: Boolean(row.message.linkedSender || row.message.senderThreadId),
      };
    }
    return null;
  }

  function readFiberRowMessage(rowEl) {
    const start = getReactFiber(rowEl);
    if (!start) return null;

    let up = start;
    for (let i = 0; up && i < 6; i += 1) {
      const hit = extractRowFromFiber(up);
      if (hit) return hit;
      up = up.return;
    }

    // Also inspect immediate children (k2 / ry components receive { row })
    let child = start.child;
    for (let i = 0; child && i < 8; i += 1) {
      const hit = extractRowFromFiber(child);
      if (hit) return hit;
      child = child.sibling;
    }
    return null;
  }

  // 4. Wire up client, settings UI, composer controller & message controller
  const bridgeClient = createBridgeClient({ getSettings: getBridgeSettings });

  let messagesController = null;
  const settingsUI = createNativeSettingsUI({
    client: bridgeClient,
    getSettings: getBridgeSettings,
    updateSettings: updateBridgeSettings,
    subscribeSettings,
    onClearCache: () => messagesController?.clearCacheState?.(),
  });

  let liveChatContext = {
    overlayActive: false,
    environmentId: null,
    threadId: null,
    threadKey: null,
    isExistingThread: false,
    sendShortcut: "enter",
    driver: null,
    providerInstanceId: null,
    model: null,
    working: false,
    runStatus: null,
    messages: [],
    send: null,
  };

  function buildFallbackChatContext(prev) {
    return {
      ...prev,
      overlayActive: false,
      environmentId: null,
      threadId: null,
      threadKey: readLocationThreadKey(),
      isExistingThread: false,
      working: false,
    };
  }

  function commitChatContext(nextCtx) {
    const prevThreadKey = liveChatContext.threadKey;
    liveChatContext = nextCtx;
    if (nextCtx.threadKey !== prevThreadKey) {
      messagesController.onThreadChange(nextCtx.threadKey);
      composerController.onThreadChange?.(nextCtx.threadKey);
    }
    return liveChatContext;
  }

  function refreshChatContextNow() {
    if (disposed) return liveChatContext;
    const composer = findMainComposer();
    const nextCtx = composer ? readFiberChatContext(composer) : buildFallbackChatContext(liveChatContext);
    return commitChatContext(nextCtx);
  }

  const composerController = createComposerController({
    client: bridgeClient,
    getSettings: getBridgeSettings,
    updateSettings: updateBridgeSettings,
    getChatContext: (fresh = false) => (fresh ? refreshChatContextNow() : liveChatContext),
    findComposer: findMainComposer,
    openSettings: () => settingsUI.open(),
    captureOriginSend,
  });

  messagesController = createMessagesController({
    client: bridgeClient,
    getSettings: getBridgeSettings,
    getChatContext: () => liveChatContext,
    findComposer: findMainComposer,
    openSettings: () => settingsUI.open(),
    readRowMessage: readFiberRowMessage,
  });

  let syncTimer = null;
  let routeFollowupTimer = null;
  let disposed = false;
  let lastContextSig = "";
  let lastComposerNode = null;

  function syncAll(force = false) {
    if (disposed) return;
    const composer = findMainComposer();
    const nextCtx = composer ? readFiberChatContext(composer) : buildFallbackChatContext(liveChatContext);
    commitChatContext(nextCtx);

    const lang = document.documentElement?.lang || "";
    const sig = `${nextCtx.overlayActive}|${nextCtx.threadKey}|${nextCtx.driver}|${nextCtx.working}|${nextCtx.sendShortcut}|${lang}`;
    const changed = force || sig !== lastContextSig || composer !== lastComposerNode;
    lastContextSig = sig;
    lastComposerNode = composer;

    if (changed) {
      composerController.sync();
      messagesController.sync();
      settingsUI.syncGeneralEntry();
    }
  }

  function scheduleSync(delayMs = 80, force = false) {
    if (disposed) return;
    if (syncTimer) {
      if (!force) return;
      clearTimeout(syncTimer);
      syncTimer = null;
    }
    syncTimer = setTimeout(() => {
      syncTimer = null;
      syncAll(force);
    }, delayMs);
  }

  const unsubSettings = subscribeSettings(() => {
    syncAll(true);
  });

  // Observe root DOM & route changes to keep context + Settings->General entry fresh
  const rootObserver =
    typeof MutationObserver === "function"
      ? new MutationObserver((mutations) => {
          for (const m of mutations) {
            const target = m.target instanceof Element ? m.target : m.target?.parentElement;
            if (target && target.closest("[data-t3tb], .xterm")) continue;
            if (m.type === "characterData") {
              // React reuses existing Text nodes when switching models via keyboard shortcut;
              // limit characterData wakeup strictly to the composer stack so streaming replies stay zero-cost.
              if (
                !target ||
                !target.closest('[data-chat-composer-stack="true"], form[data-chat-composer-form="true"]')
              ) {
                continue;
              }
              scheduleSync(60, false);
              return;
            }
            scheduleSync(120, false);
            return;
          }
        })
      : null;

  if (rootObserver && document.body) {
    rootObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  // Observe <html lang="..."> changes (T3 hydrates <Fee /> after dom-ready & updates lang in Settings)
  const langObserver =
    typeof MutationObserver === "function" && document.documentElement
      ? new MutationObserver(() => {
          scheduleSync(20, true);
        })
      : null;

  if (langObserver && document.documentElement) {
    langObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["lang"] });
  }

  function scheduleRouteSync() {
    if (disposed) return;
    scheduleSync(0, true);
    if (routeFollowupTimer) clearTimeout(routeFollowupTimer);
    routeFollowupTimer = setTimeout(() => {
      routeFollowupTimer = null;
      if (!disposed) syncAll(true);
    }, 40);
  }

  let origPushState = null;
  let origReplaceState = null;
  let wrappedPushState = null;
  let wrappedReplaceState = null;
  try {
    if (typeof window.history?.pushState === "function") {
      origPushState = window.history.pushState;
      wrappedPushState = function (...args) {
        const ret = origPushState.apply(this, args);
        scheduleRouteSync();
        return ret;
      };
      window.history.pushState = wrappedPushState;
    }
    if (typeof window.history?.replaceState === "function") {
      origReplaceState = window.history.replaceState;
      wrappedReplaceState = function (...args) {
        const ret = origReplaceState.apply(this, args);
        scheduleRouteSync();
        return ret;
      };
      window.history.replaceState = wrappedReplaceState;
    }
  } catch {
    // Ignore read-only history mocks
  }

  const onRouteChange = () => scheduleRouteSync();
  const onVisibilityChange = () => {
    if (!document.hidden) scheduleSync(40, true);
  };
  window.addEventListener("hashchange", onRouteChange);
  window.addEventListener("popstate", onRouteChange);
  document.addEventListener("visibilitychange", onVisibilityChange);
  const pollTimer = setInterval(() => {
    if (!disposed && !document.hidden) syncAll(false);
  }, 1500);

  // Warm up plugin's own provider registry on boot (auto-seeds once from OMP if providers.json doesn't exist yet)
  void bridgeClient
    .getProviders()
    .then((res) => {
      if (disposed) return;
      const latest = getBridgeSettings();
      const providers = Array.isArray(res?.providers) ? res.providers : [];
      if (providers.length > 0) {
        const eff = resolveEffectiveModelSelection(latest, res);
        const patch = {};
        if (eff.providerId && (latest.providerId !== eff.providerId || latest.modelId !== eff.modelId)) {
          patch.providerId = eff.providerId;
          patch.modelId = eff.modelId;
        }
        if (latest.fallbackProviderId && !providers.some((p) => p.id === latest.fallbackProviderId)) {
          patch.fallbackProviderId = "";
          patch.fallbackModelId = "";
        }
        if (Object.keys(patch).length > 0) {
          updateBridgeSettings(patch);
        }
      }
      syncAll(true);
    })
    .catch(() => {});

  syncAll(true);

  window.__t3tbOpenSettings = () => settingsUI.open();
  window.__t3tbDispose = () => {
    disposed = true;
    if (syncTimer) clearTimeout(syncTimer);
    if (routeFollowupTimer) clearTimeout(routeFollowupTimer);
    clearInterval(pollTimer);
    rootObserver?.disconnect();
    langObserver?.disconnect();
    window.removeEventListener("hashchange", onRouteChange);
    window.removeEventListener("popstate", onRouteChange);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("storage", onWindowStorage);
    try {
      if (origPushState && window.history?.pushState === wrappedPushState) {
        window.history.pushState = origPushState;
      }
      if (origReplaceState && window.history?.replaceState === wrappedReplaceState) {
        window.history.replaceState = origReplaceState;
      }
    } catch {
      // Ignore read-only history mocks
    }
    unsubSettings();
    settingsUI.dispose();
    composerController.dispose();
    messagesController.dispose();
    delete window.__t3tbDispose;
    delete window.__t3tbOpenSettings;
  };
}
