// Composer interception controller for t3-translate-bridge.
// Intercepts Chinese prompts on Enter / Send click / form submit, translates via OMP provider,
// uses native TipTap/ProseMirror transactions (`editorEl.editor`) when available to preserve
// @file / /skill inline atom chips and synchronously update React state before submit.
// Loaded inside `function (host) { "use strict"; ... }`. Do NOT use import/export.

function createComposerController({
  client,
  getSettings,
  updateSettings,
  getChatContext,
  findComposer,
  openSettings,
  captureOriginSend,
}) {
  const MAX_THREAD_STATES = 64;
  const DEFAULT_THREAD_STATE_KEY = "__default__";
  let attachedComposer = null;
  let barHost = null;
  let barEl = null;
  let bypassNextSend = false;
  let isWritingEditor = false;
  let lastBarSig = "";
  let activeThreadKey = null;
  let disposed = false;
  const threadStates = new Map(); // stateKey -> { translating, abortId, hasDetachedSend, lastError, lastFailedText, lastSendIntent, originEditorText }

  function resolveStateKey(threadKey) {
    return typeof threadKey === "string" && threadKey ? threadKey : DEFAULT_THREAD_STATE_KEY;
  }

  function getThreadState(threadKey, create = false) {
    const key = resolveStateKey(threadKey);
    let st = threadStates.get(key);
    if (!st && create) {
      st = {
        translating: false,
        abortId: 0,
        hasDetachedSend: false,
        lastError: "",
        lastFailedText: "",
        lastSendIntent: null,
        originEditorText: "",
      };
      threadStates.set(key, st);
      let guard = 0;
      while (threadStates.size > MAX_THREAD_STATES && guard < MAX_THREAD_STATES) {
        guard += 1;
        const oldestKey = threadStates.keys().next().value;
        if (oldestKey === undefined || oldestKey === key) break;
        const oldest = threadStates.get(oldestKey);
        threadStates.delete(oldestKey);
        if (oldest?.translating) {
          threadStates.set(oldestKey, oldest);
        }
      }
    }
    return st || null;
  }

  function getCurrentThreadKey(fresh = false) {
    const ctx = getChatContext(fresh);
    return ctx?.threadKey || activeThreadKey || null;
  }

  function getCurrentThreadState(fresh = false, create = false) {
    return getThreadState(getCurrentThreadKey(fresh), create);
  }

  function cancelThreadTranslation(st) {
    if (!st || !st.translating) return false;
    st.abortId += 1;
    st.translating = false;
    st.hasDetachedSend = false;
    st.originEditorText = "";
    return true;
  }

  const SEND_LABEL_RE =
    /\b(?:send|submit|queue|steer|compact and send|update queued)\b|发送|提交|加入队列|队列|排队|引导|压缩后发送|压缩并发送|再发送|更新排队/i;
  const STOP_LABEL_RE = /\b(?:stop|cancel|interrupt)\b|停止|取消|中断/i;
  const RESUME_LABEL_RE = /\bresume\b|恢复/i;

  function findForm(composer) {
    if (!composer) return null;
    if (typeof composer.matches === "function" && composer.matches('form[data-chat-composer-form="true"], form')) {
      return composer;
    }
    return (
      composer.querySelector?.('form[data-chat-composer-form="true"]') ||
      composer.querySelector?.("form") ||
      composer.closest?.('form[data-chat-composer-form="true"]') ||
      composer.closest?.("form") ||
      null
    );
  }

  function findEditor(composer) {
    if (!composer) return null;
    return (
      composer.querySelector('[data-testid="composer-editor"]') ||
      composer.querySelector(".composer-tiptap") ||
      composer.querySelector('[contenteditable="true"][role="textbox"]') ||
      composer.querySelector('[contenteditable="true"]') ||
      composer.querySelector("textarea") ||
      null
    );
  }

  function getTipTapEditor(editorEl) {
    const inst = editorEl?.editor;
    if (inst && inst.state?.doc && inst.view && typeof inst.view.dispatch === "function") {
      return inst;
    }
    return null;
  }

  function isButtonInteractable(btn) {
    if (!btn || btn.disabled) return false;
    if (btn.closest?.('[data-t3tb], [hidden], [inert], [aria-hidden="true"]')) return false;
    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      try {
        const st = window.getComputedStyle(btn);
        if (st && (st.display === "none" || st.visibility === "hidden")) return false;
      } catch {
        // Ignore mock DOM nodes in unit tests
      }
    }
    return true;
  }

  function findSendButton(composer) {
    if (!composer) return null;
    const form = findForm(composer) || composer;
    const submitBtns = [...form.querySelectorAll('button[type="submit"]')].filter(isButtonInteractable);
    for (const btn of submitBtns) {
      const label = (
        btn.getAttribute("aria-label") ||
        btn.getAttribute("title") ||
        btn.textContent ||
        ""
      ).trim();
      if (!STOP_LABEL_RE.test(label)) return btn;
    }

    // T3 0.1.17 resting/collapsed inline send button (`type="button"` with `data-chat-composer-transition-actions="true"`):
    // locale-independent match so resting send clicks work across all UI languages & "加入队列"/"压缩后发送".
    const transitionActionBtns = [...form.querySelectorAll('button[data-chat-composer-transition-actions="true"]')].filter(
      isButtonInteractable,
    );
    for (const btn of transitionActionBtns) {
      const label = (
        btn.getAttribute("aria-label") ||
        btn.getAttribute("title") ||
        btn.textContent ||
        ""
      ).trim();
      if (STOP_LABEL_RE.test(label) || RESUME_LABEL_RE.test(label)) continue;
      return btn;
    }

    const footer =
      composer.querySelector('[data-chat-composer-footer="true"], [data-chat-composer-controls="footer"]') || composer;
    const candidates = [...footer.querySelectorAll("button")].filter(isButtonInteractable);
    for (const btn of candidates) {
      const label = (
        btn.getAttribute("aria-label") ||
        btn.getAttribute("title") ||
        btn.textContent ||
        ""
      ).trim();
      const slot = (btn.getAttribute("data-slot") || "").toLowerCase();
      if (STOP_LABEL_RE.test(label) || RESUME_LABEL_RE.test(label)) continue;
      if (slot.includes("send") || SEND_LABEL_RE.test(label)) {
        return btn;
      }
    }
    return null;
  }

  function chipDisplayLabel(chip) {
    const attrs = chip?.attrs && typeof chip.attrs === "object" ? chip.attrs : {};
    const typeName = String(chip?.type?.name || "").toLowerCase();
    // T3 0.1.17 real TipTap nodes: composer-skill (`skillName`) & composer-mention/model/secret/citation/context-reference (`source`)
    if (typeName === "composer-skill") {
      const skillName = String(attrs.skillName || attrs.label || attrs.name || "").trim();
      if (!skillName) return "";
      return skillName.startsWith("/") || skillName.startsWith("$") ? skillName : `$${skillName}`;
    }
    if (typeof attrs.source === "string" && attrs.source.trim()) {
      return attrs.source.trim();
    }
    const raw = attrs.label || attrs.name || attrs.path || attrs.value || attrs.id || "";
    const text = String(raw).trim();
    if (!text) return "";
    if (typeName.includes("mention") && !text.startsWith("@")) return `@${text}`;
    if (typeName.includes("skill") && !text.startsWith("/")) return `/${text}`;
    return text;
  }

  function applyTextMarks(text, marks) {
    if (!text || !Array.isArray(marks) || marks.length === 0) return text;
    const names = marks.map((m) => String(m?.type?.name || "")).filter(Boolean);
    if (names.length === 0) return text;
    const lead = text.match(/^\s*/)?.[0] || "";
    const trail = text.slice(lead.length).match(/\s*$/)?.[0] || "";
    const core = text.slice(lead.length, text.length - trail.length);
    if (!core) return text;
    let out = core;
    if (names.includes("code") && !out.includes("`")) out = `\`${out}\``;
    if (names.includes("bold")) out = `**${out}**`;
    if (names.includes("italic")) out = `*${out}*`;
    if (names.includes("strike")) out = `~~${out}~~`;
    return `${lead}${out}${trail}`;
  }

  /**
   * Extract editor content recursively across nested ProseMirror block trees
   * (paragraphs, headings, bulletList/orderedList/taskList, blockquotes, codeBlocks) while preserving
   * TipTap inline marks (`code`, `bold`, `italic`, `strike`) and EVERY @file/$skill chip as `[[T3_REF_N]]`.
   */
  function extractComposerPayload(editorEl) {
    const tt = getTipTapEditor(editorEl);
    if (tt) {
      const chips = [];
      const chipLabels = [];

      const serializeInline = (node) => {
        let out = "";
        node.forEach((child) => {
          if (child.isText) {
            out += applyTextMarks(child.text || "", child.marks);
          } else if (child.type?.name === "hardBreak") {
            out += "\n";
          } else if (child.isInline && child.isAtom) {
            const idx = chips.length;
            chips.push(child);
            chipLabels.push(chipDisplayLabel(child));
            out += `[[T3_REF_${idx}]]`;
          } else if (typeof child.forEach === "function" && child.childCount > 0) {
            out += serializeInline(child);
          } else if (typeof child.textContent === "string") {
            out += child.textContent;
          }
        });
        return out;
      };

      const serializeBlock = (node, prefix = "") => {
        const typeName = String(node.type?.name || "");
        if (typeName === "codeBlock") {
          const lang = String(node.attrs?.language || "").trim();
          const rawFence = typeof node.attrs?.fence === "string" ? node.attrs.fence.trim() : "";
          const fence = /^(`{3,}|~{3,})$/.test(rawFence) ? rawFence : "```";
          return [`${prefix}${fence}${lang}\n${node.textContent || ""}\n${prefix}${fence}`];
        }
        if (typeName === "heading") {
          const level = Math.min(6, Math.max(1, Number(node.attrs?.level) || 1));
          return [`${prefix}${"#".repeat(level)} ${serializeInline(node)}`];
        }
        if (typeName === "horizontalRule") {
          return [`${prefix}---`];
        }
        if (node.isTextblock) {
          return [`${prefix}${serializeInline(node)}`];
        }
        if (typeName === "bulletList" || typeName === "taskList") {
          const lines = [];
          node.forEach((item) => {
            const itemLines = serializeBlock(item, "");
            const checkPrefix =
              item.type?.name === "taskItem" || typeName === "taskList"
                ? item.attrs?.checked
                  ? "[x] "
                  : "[ ] "
                : "";
            itemLines.forEach((l, idx) => {
              lines.push(idx === 0 ? `${prefix}- ${checkPrefix}${l}` : `${prefix}  ${l}`);
            });
          });
          return lines;
        }
        if (typeName === "orderedList") {
          const lines = [];
          let num = Number(node.attrs?.start) || 1;
          node.forEach((item) => {
            const itemLines = serializeBlock(item, "");
            itemLines.forEach((l, idx) => {
              lines.push(idx === 0 ? `${prefix}${num}. ${l}` : `${prefix}   ${l}`);
            });
            num += 1;
          });
          return lines;
        }
        if (typeName === "blockquote") {
          const lines = [];
          node.forEach((child) => {
            lines.push(...serializeBlock(child, `${prefix}> `));
          });
          return lines;
        }
        if (typeof node.forEach === "function" && node.childCount > 0) {
          const lines = [];
          node.forEach((child) => {
            lines.push(...serializeBlock(child, prefix));
          });
          return lines;
        }
        return [prefix + (node.textContent || "")];
      };

      const lines = [];
      tt.state.doc.forEach((blockNode) => {
        lines.push(...serializeBlock(blockNode, ""));
      });
      const text = lines.join("\n");
      return { text, chips, chipLabels, tiptap: tt };
    }

    const text = readEditorText(editorEl);
    return { text, chips: [], chipLabels: [], tiptap: null };
  }

  function ensureAllChipPlaceholders(text, chipCount) {
    const str = String(text ?? "");
    if (!chipCount || chipCount <= 0) return str;
    const used = new Set();
    const refRe = /\[\[T3_REF_(\d+)\]\]/g;
    let m;
    while ((m = refRe.exec(str)) !== null) {
      const idx = Number(m[1]);
      if (Number.isInteger(idx) && idx >= 0 && idx < chipCount) used.add(idx);
    }
    const missing = [];
    for (let i = 0; i < chipCount; i += 1) {
      if (!used.has(i)) missing.push(`[[T3_REF_${i}]]`);
    }
    if (missing.length === 0) return str;
    return str ? `${missing.join(" ")} ${str}` : missing.join(" ");
  }

  /**
   * Reconstruct TipTap/ProseMirror document from translated text + preserved inline atom chips,
   * restoring a valid end-of-document selection and dispatching synchronously so React updates.
   */
  function writeTipTapDocument(tt, nextText, chips = []) {
    try {
      const { state, view } = tt;
      const { schema, doc } = state;
      const paraType = schema.nodes?.paragraph;
      if (!paraType) return false;

      if (!nextText) {
        const emptyPara = paraType.create();
        const tr = state.tr.replaceWith(0, doc.content.size, emptyPara);
        if (typeof state.selection?.constructor?.near === "function" && typeof tr.setSelection === "function") {
          try {
            tr.setSelection(state.selection.constructor.near(tr.doc.resolve(tr.doc.content.size)));
          } catch {
            // Keep default selection
          }
        }
        tr.scrollIntoView?.();
        view.dispatch(tr);
        return true;
      }

      const reconciledText = ensureAllChipPlaceholders(nextText, chips.length);
      const lines = reconciledText.replace(/\r\n/g, "\n").split("\n");
      const paraNodes = [];

      for (const line of lines) {
        const inlineNodes = [];
        if (chips.length > 0) {
          const refRe = /\[\[T3_REF_(\d+)\]\]/g;
          let lastIdx = 0;
          let m;
          while ((m = refRe.exec(line)) !== null) {
            if (m.index > lastIdx) {
              const seg = line.slice(lastIdx, m.index);
              if (seg) inlineNodes.push(schema.text(seg));
            }
            const chipIdx = Number(m[1]);
            if (Number.isInteger(chipIdx) && chipIdx >= 0 && chipIdx < chips.length) {
              inlineNodes.push(chips[chipIdx]);
            }
            lastIdx = refRe.lastIndex;
          }
          if (lastIdx < line.length) {
            const tail = line.slice(lastIdx);
            if (tail) inlineNodes.push(schema.text(tail));
          }
        } else if (line) {
          inlineNodes.push(schema.text(line));
        }
        paraNodes.push(paraType.create(null, inlineNodes));
      }

      const tr = state.tr.replaceWith(0, doc.content.size, paraNodes);
      if (typeof state.selection?.constructor?.near === "function" && typeof tr.setSelection === "function") {
        try {
          tr.setSelection(state.selection.constructor.near(tr.doc.resolve(tr.doc.content.size)));
        } catch {
          // Keep default selection
        }
      }
      tr.scrollIntoView?.();
      view.dispatch(tr);
      return true;
    } catch {
      return false;
    }
  }

  function readEditorText(editor) {
    if (!editor) return "";
    if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
      return String(editor.value || "");
    }
    return String(editor.innerText ?? editor.textContent ?? "").replace(/\u00a0/g, " ");
  }

  function editorMatchesText(editor, expected) {
    return normalizeWhitespace(readEditorText(editor)) === normalizeWhitespace(expected);
  }

  function writeEditorText(editor, nextText, chips = []) {
    if (!editor) return false;
    try {
      // Priority 1: Native TipTap/ProseMirror transaction (synchronous React sync + lossless @file chips!)
      const tt = getTipTapEditor(editor);
      if (tt) {
        const ok = writeTipTapDocument(tt, nextText, chips);
        if (ok) return true;
      }

      editor.focus();
      if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
        const proto =
          editor.tagName === "TEXTAREA"
            ? window.HTMLTextAreaElement.prototype
            : window.HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) setter.call(editor, nextText);
        else editor.value = nextText;
        editor.dispatchEvent(
          typeof InputEvent === "function"
            ? new InputEvent("input", {
                bubbles: true,
                cancelable: false,
                inputType: "insertReplacementText",
                data: nextText,
              })
            : new Event("input", { bubbles: true }),
        );
        editor.dispatchEvent(new Event("change", { bubbles: true }));
        return editorMatchesText(editor, nextText);
      }

      // Non-TipTap contenteditable fallback (never overwrites editor.textContent directly)
      const selectAll = () => {
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(editor);
        selection?.removeAllRanges();
        selection?.addRange(range);
      };

      selectAll();
      if (nextText === "") {
        document.execCommand("delete", false);
      } else {
        document.execCommand("insertText", false, nextText);
      }
      return editorMatchesText(editor, nextText);
    } catch {
      return false;
    }
  }

  function waitTwoFrames() {
    return new Promise((resolve) => {
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      } else {
        setTimeout(resolve, 35);
      }
    });
  }

  function hasPendingAttachments(composer) {
    if (!composer) return false;
    return Boolean(
      composer.querySelector('img[src^="blob:"], img[src^="data:"], [data-slot*="attachment"]'),
    );
  }

  function isMenuPopupOpen() {
    return Boolean(
      document.querySelector('[role="listbox"]:not([hidden]), [data-slot="mention-menu"]'),
    );
  }

  function triggerNativeSend(composer, editor, sendIntent = null, finalText = "") {
    bypassNextSend = true;
    setTimeout(() => {
      bypassNextSend = false;
    }, 0);

    // Only replay modifier KeyboardEvent when user explicitly invoked an alternate send shortcut
    // (Queue/Steer/Background/NextThread). Normal foreground sends always click the Send button so
    // line-count changes across translation (e.g. 2-line ZH -> 1-line EN in mod-enter-multiline)
    // never accidentally flip into an alternate command!
    if (sendIntent?.isAlternateSend && editor && typeof KeyboardEvent === "function") {
      const needsModAfter = t3RequiresModifier(sendIntent.shortcut, finalText);
      editor.focus?.();
      editor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          ctrlKey: Boolean(sendIntent.ctrlKey),
          metaKey: Boolean(sendIntent.metaKey),
          shiftKey: needsModAfter,
          bubbles: true,
          cancelable: true,
        }),
      );
      return true;
    }

    const sendBtn = findSendButton(composer);
    if (sendBtn) {
      sendBtn.click();
      return true;
    }
    const form = findForm(composer);
    if (form && typeof form.requestSubmit === "function") {
      try {
        form.requestSubmit();
        return true;
      } catch {
        // Fall through
      }
    }
    if (editor && typeof KeyboardEvent === "function") {
      editor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
        }),
      );
      return true;
    }
    return false;
  }

  function activeModelLabel(settings) {
    const s = normalizeSettings(settings);
    const cat = client.getCachedCatalog?.() || null;
    const eff = resolveEffectiveModelSelection(s, cat);
    if (eff.providerId && eff.modelId) return `${eff.providerId}/${eff.modelId}`;
    if (s.providerId && s.modelId && !cat) return `${s.providerId}/${s.modelId}`;
    return t3tbT("未配置翻译模型", "Configure model");
  }

  function renderBar() {
    if (!barEl) return;
    const settings = getSettings();
    const ctx = getChatContext();
    const currentKey = ctx?.threadKey || activeThreadKey || null;
    const st = getThreadState(currentKey, false);
    const isTranslating = Boolean(st?.translating);
    const errText = st?.lastError || "";
    const driver = ctx?.driver || "";
    const driverActive = ctx?.overlayActive !== false && isDriverEnabled(driver, settings);
    const shouldHide = ctx?.overlayActive === false || !settings.showComposerBar || !attachedComposer;
    const modelLabel = activeModelLabel(settings);
    const langTag = isZhUi() ? "zh" : "en";
    const hasEditableInput = Boolean(findEditor(attachedComposer));
    const barSig = shouldHide
      ? "hidden"
      : `${settings.mode}|${modelLabel}|${isTranslating ? 1 : 0}|${errText}|${driverActive ? 1 : 0}|${driver}|${settings.translatePrompt ? 1 : 0}|${hasEditableInput ? 1 : 0}|${langTag}|${currentKey || ""}`;

    if (barSig === lastBarSig && barEl.isConnected !== false) {
      return;
    }
    lastBarSig = barSig;

    if (shouldHide) {
      barEl.hidden = true;
      return;
    }

    barEl.hidden = false;
    barEl.textContent = "";
    barEl.removeAttribute("data-state");

    const left = document.createElement("div");
    left.className = "t3tb-composer-left";

    const modePill = document.createElement("button");
    modePill.type = "button";
    modePill.className = "t3tb-pill";
    modePill.setAttribute("data-mode", settings.mode);
    modePill.textContent = modeShortLabel(settings.mode);
    modePill.title = t3tbT(
      "点击切换模式：双语对照 → 仅译文 → 关闭",
      "Click to cycle mode: bilingual → translated only → off",
    );
    modePill.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const idx = T3TB_MODES.indexOf(settings.mode);
      const nextMode = T3TB_MODES[(idx + 1) % T3TB_MODES.length];
      updateSettings({ mode: nextMode });
    };
    left.appendChild(modePill);

    const modelBtn = document.createElement("button");
    modelBtn.type = "button";
    modelBtn.className = "t3tb-model-tag";
    modelBtn.textContent = activeModelLabel(settings);
    modelBtn.title = t3tbT("打开翻译桥接设置（管理模型与供应商）", "Open Translate Bridge settings (manage providers & models)");
    modelBtn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      openSettings?.();
    };
    left.appendChild(modelBtn);

    const right = document.createElement("div");
    right.className = "t3tb-composer-right";

    if (isTranslating) {
      barEl.setAttribute("data-state", "translating");
      const status = document.createElement("span");
      status.className = "t3tb-status-text";
      status.textContent = t3tbT("正在翻译为英文…", "Translating to English…");
      right.appendChild(status);

      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "t3tb-btn-inline";
      cancelBtn.textContent = t3tbT("取消", "Cancel");
      cancelBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const curSt = getCurrentThreadState(true, false);
        cancelThreadTranslation(curSt);
        renderBar();
      };
      right.appendChild(cancelBtn);
    } else if (errText) {
      barEl.setAttribute("data-state", "error");
      const errSpan = document.createElement("span");
      errSpan.className = "t3tb-status-text";
      errSpan.textContent = t3tbT(`翻译失败：${errText}`, `Failed: ${errText}`);
      errSpan.title = errText;
      right.appendChild(errSpan);

      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "t3tb-btn-inline";
      retryBtn.textContent = t3tbT("重试", "Retry");
      retryBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const curSt = getCurrentThreadState(true, false);
        const editor = findEditor(attachedComposer);
        const payload = extractComposerPayload(editor);
        const text = payload.text.trim() ? payload.text : curSt?.lastFailedText || "";
        if (text.trim()) void handleTranslateAndSend(attachedComposer, editor, { ...payload, text }, curSt?.lastSendIntent || null);
      };
      right.appendChild(retryBtn);

      const sendRawBtn = document.createElement("button");
      sendRawBtn.type = "button";
      sendRawBtn.className = "t3tb-btn-inline";
      sendRawBtn.textContent = t3tbT("直接发原文", "Send raw");
      sendRawBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const curSt = getCurrentThreadState(true, false);
        const intent = curSt?.lastSendIntent || null;
        if (curSt) {
          curSt.lastError = "";
          curSt.lastFailedText = "";
          curSt.lastSendIntent = null;
        }
        renderBar();
        triggerNativeSend(attachedComposer, findEditor(attachedComposer), intent);
      };
      right.appendChild(sendRawBtn);
    } else {
      const hint = document.createElement("span");
      hint.className = "t3tb-status-text";
      if (settings.mode === "off") {
        hint.textContent = t3tbT("已暂停", "Paused");
      } else if (!driverActive) {
        hint.textContent = driver
          ? t3tbT(`当前 ${driver} 未启用翻译`, `Inactive for ${driver}`)
          : t3tbT("等待会话…", "Waiting for thread…");
      } else if (settings.translatePrompt && hasEditableInput) {
        hint.textContent = t3tbT(
          `${driver || "agent"} · 发送自动中→英`,
          `${driver || "agent"} · auto translate on send`,
        );
      } else {
        hint.textContent = t3tbT("仅翻译回复", "Replies only");
      }
      right.appendChild(hint);
    }

    barEl.appendChild(left);
    barEl.appendChild(right);
  }

  async function handleTranslateAndSend(composer, editor, payload, sendIntent = null) {
    const settings = getSettings();
    const ctx = getChatContext(true);
    const originThreadKey = ctx?.threadKey || null;
    if (originThreadKey) activeThreadKey = originThreadKey;
    const state = getThreadState(originThreadKey, true);

    const rawText = payload.text;
    const chips = Array.isArray(payload.chips) ? payload.chips : [];
    const chipLabels = Array.isArray(payload.chipLabels) ? payload.chipLabels : [];
    const originSnapshot = extractComposerPayload(editor);
    const originEditorText = originSnapshot.text;
    const originChipCount = originSnapshot.chips.length;
    const canExpandAllChips =
      chips.length === 0 ||
      (chipLabels.length === chips.length && chipLabels.every((l) => typeof l === "string" && l.length > 0));

    // Capture T3 Code's thread-bound detached send handle while still on the origin thread so
    // switching to another thread mid-translation sends cleanly to the origin thread without
    // ever touching the newly active thread's editor or send button.
    const detachedHandle =
      originThreadKey && canExpandAllChips && typeof captureOriginSend === "function"
        ? captureOriginSend(composer, sendIntent)
        : null;

    const myAbortId = ++state.abortId;
    state.translating = true;
    state.hasDetachedSend = Boolean(detachedHandle && typeof detachedHandle.send === "function");
    state.lastError = "";
    state.lastFailedText = rawText;
    state.lastSendIntent = sendIntent;
    state.originEditorText = originEditorText;
    renderBar();

    const expandRefs = (str) =>
      String(str)
        .replace(/\[\[T3_REF_(\d+)\]\]/g, (_m, idxStr) => chipLabels[Number(idxStr)] || "")
        .trim();

    const isStillSameActiveComposer = (checkCtx) => {
      if (checkCtx?.overlayActive === false) return false;
      const liveKey = checkCtx?.threadKey || null;
      if (originThreadKey) {
        if (!liveKey || liveKey !== originThreadKey) return false;
      } else if (liveKey) {
        return false;
      }
      const liveComposer = typeof findComposer === "function" ? findComposer() : null;
      if (liveComposer !== composer || composer !== attachedComposer) return false;
      if (composer?.isConnected === false || editor?.isConnected === false) return false;
      const liveEditor = findEditor(composer);
      if (liveEditor !== editor) return false;
      return true;
    };

    try {
      const res = await client.translatePrompt(rawText, settings, { chipLabels });
      if (disposed || myAbortId !== state.abortId) return;

      const english = String(res?.translated || "").trim();
      if (!english) throw new Error(t3tbT("翻译结果为空", "Empty translation result"));
      const finalEnglish = ensureAllChipPlaceholders(english, chips.length);
      const expandedOrig = chips.length > 0 && chipLabels.length > 0 ? expandRefs(rawText) : rawText.trim();
      const expandedEng = chips.length > 0 && chipLabels.length > 0 ? expandRefs(finalEnglish) : finalEnglish.trim();

      // Remember label-expanded display pair locally (preserving newlines and any restored chips so
      // it matches T3's h6(doc) row.message.text hash 1:1 on the very first render!)
      if (chips.length > 0 && chipLabels.length > 0 && expandedOrig && expandedEng) {
        client.rememberPromptLocal(expandedOrig, expandedEng);
      }

      state.translating = false;
      state.hasDetachedSend = false;
      state.lastError = "";
      state.lastFailedText = "";
      state.lastSendIntent = null;
      state.originEditorText = "";

      const afterRpcCtx = getChatContext(true);
      if (disposed || myAbortId !== state.abortId) {
        renderBar();
        return;
      }

      if (isStillSameActiveComposer(afterRpcCtx)) {
        // Verify live editor content still matches the pre-translation snapshot so user edits
        // or silent React editor reuse across threads can NEVER be overwritten or mis-sent.
        const currentPayload = extractComposerPayload(editor);
        const matchesOriginEditor =
          normalizeWhitespace(currentPayload.text) === normalizeWhitespace(originEditorText) &&
          currentPayload.chips.length === originChipCount;
        if (!matchesOriginEditor) {
          renderBar();
          return;
        }

        renderBar();

        let wrote = false;
        isWritingEditor = true;
        try {
          wrote = writeEditorText(editor, finalEnglish, chips);
        } finally {
          isWritingEditor = false;
        }
        if (wrote) {
          const postWriteText = extractComposerPayload(editor).text;
          await waitTwoFrames();
          if (disposed || myAbortId !== state.abortId) return;
          const beforeSendCtx = getChatContext(true);
          if (!isStillSameActiveComposer(beforeSendCtx)) {
            if (detachedHandle && typeof detachedHandle.send === "function" && expandedEng) {
              await detachedHandle.send(expandedEng);
            }
            return;
          }
          const preSendPayload = extractComposerPayload(editor);
          if (normalizeWhitespace(preSendPayload.text) !== normalizeWhitespace(postWriteText)) {
            return;
          }
          triggerNativeSend(composer, editor, sendIntent, finalEnglish);
          return;
        }

        throw new Error(
          t3tbT(
            "无法将译文写回输入框，请重试或手动粘贴。",
            "Could not update composer text. Please retry or paste manually.",
          ),
        );
      }

      // User switched away from the origin thread while translating:
      // NEVER touch the active thread's editor or click its Send button.
      renderBar();
      if (detachedHandle && typeof detachedHandle.send === "function" && expandedEng) {
        await detachedHandle.send(expandedEng);
      }
      return;
    } catch (err) {
      if (disposed || myAbortId !== state.abortId) return;
      state.translating = false;
      state.hasDetachedSend = false;
      state.originEditorText = "";
      state.lastFailedText = rawText;
      state.lastSendIntent = sendIntent;
      state.lastError = formatBridgeError(err);
      renderBar();
    }
  }

  function readClientSendShortcut(ctx) {
    try {
      const raw = typeof window !== "undefined" ? window.localStorage?.getItem?.("t3code:client-settings:v1") : null;
      if (raw) {
        const parsed = JSON.parse(raw);
        if (typeof parsed?.sendShortcut === "string" && parsed.sendShortcut) {
          return parsed.sendShortcut;
        }
      }
    } catch {
      // Ignore storage errors
    }
    return ctx?.sendShortcut || "enter";
  }

  function t3RequiresModifier(shortcut, text) {
    const sc = String(shortcut || "enter").toLowerCase();
    return sc === "mod-enter" || (sc === "mod-enter-multiline" && /[\r\n]/.test(String(text ?? "")));
  }

  function requiresModifierToSend(editor, rawText, ctx) {
    // 1. User configured T3 client sendShortcut: "mod-enter" always requires Mod+Enter,
    //    while "mod-enter-multiline" requires Mod+Enter ONLY when text already contains a newline.
    if (t3RequiresModifier(readClientSendShortcut(ctx), rawText)) return true;
    // 2. Unclosed fenced code block in composer (matches T3 `ft(sendShortcut, prompt)`)
    if (hasUnclosedCodeFence(rawText)) return true;
    // 3. TipTap cursor inside codeBlock / listItem / taskItem (in T3, plain Enter in blockquote still sends!)
    const tt = getTipTapEditor(editor);
    if (tt && typeof tt.isActive === "function") {
      try {
        if (tt.isActive("codeBlock") || tt.isActive("listItem") || tt.isActive("taskItem")) {
          return true;
        }
      } catch {
        // Ignore
      }
    }
    return false;
  }

  function isLiteralModeEditor(editorEl) {
    if (!editorEl || typeof editorEl !== "object") return false;
    if (editorEl.getAttribute?.("data-literal-text") === "true") return true;
    for (const key of Object.keys(editorEl)) {
      if (key.startsWith("__reactFiber$") || key.startsWith("__reactInternalInstance$")) {
        let cur = editorEl[key];
        for (let i = 0; cur && i < 8; i += 1) {
          if (cur.memoizedProps?.literalText === true) return true;
          cur = cur.return;
        }
      }
    }
    return false;
  }

  function shouldInterceptNow(composer) {
    if (disposed || bypassNextSend) return false;
    const settings = getSettings();
    // Synchronously read fresh Fiber context on send attempt so keyboard-shortcut model switches have 0ms lag
    const ctx = getChatContext(true);
    if (ctx?.overlayActive === false) return false;
    if (!isDriverEnabled(ctx?.driver, settings)) return false;
    if (!settings.translatePrompt) return false;
    const editor = findEditor(composer);
    if (!editor) return false;
    if (ctx?.isLiteralPendingAnswer || isLiteralModeEditor(editor)) return false;
    const payload = extractComposerPayload(editor);
    const proseCheckText = payload.text.replace(/\[\[T3_REF_\d+\]\]/g, " ");
    if (!shouldTranslatePrompt(proseCheckText, settings)) {
      const curSt = getThreadState(ctx?.threadKey || activeThreadKey, false);
      if (curSt?.lastError) {
        curSt.lastError = "";
        curSt.lastFailedText = "";
        curSt.lastSendIntent = null;
        renderBar();
      }
      return false;
    }
    return { editor, payload, ctx };
  }

  function onComposerInput(e) {
    if (disposed || bypassNextSend || isWritingEditor) return;
    const target = e?.target instanceof Element ? e.target : null;
    if (target && target.closest?.("[data-t3tb]")) return;
    const curSt = getCurrentThreadState(true, false);
    if (!curSt?.translating) return;
    const editor = findEditor(attachedComposer);
    if (!editor) return;
    if (target && typeof editor.contains === "function" && !editor.contains(target)) return;
    const livePayload = extractComposerPayload(editor);
    if (normalizeWhitespace(livePayload.text) !== normalizeWhitespace(curSt.originEditorText)) {
      cancelThreadTranslation(curSt);
      renderBar();
    }
  }

  function onComposerKeyDown(e) {
    if (e.key === "Escape" && !e.isComposing) {
      const curSt = getCurrentThreadState(true, false);
      if (cancelThreadTranslation(curSt)) {
        renderBar();
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
    }
    if (e.key !== "Enter" || e.repeat) return;
    if (e.altKey || e.isComposing || e.keyCode === 229) return;
    const hasMod = Boolean(e.ctrlKey || e.metaKey);
    // Plain Shift+Enter always inserts a newline
    if (e.shiftKey && !hasMod) return;
    if (isMenuPopupOpen()) return;

    const curSt = getCurrentThreadState(true, false);
    if (curSt?.translating) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }

    const match = shouldInterceptNow(attachedComposer);
    if (!match) return;

    const shortcut = readClientSendShortcut(match.ctx);
    const shortcutNeedsMod = t3RequiresModifier(shortcut, match.payload.text);

    // In T3 0.1.17, Mod+Shift+Enter is ONLY a send shortcut when composerRequiresModifier is true!
    // In plain "enter" mode (or single-line mod-enter-multiline), T3 ignores Mod+Shift+Enter.
    if (e.shiftKey && hasMod && !shortcutNeedsMod) {
      return;
    }

    // Respect T3's newline behavior inside unclosed code fences, lists, or Cmd/Ctrl+Enter mode
    if (requiresModifierToSend(match.editor, match.payload.text, match.ctx) && !hasMod) {
      return;
    }

    const isAlternateSend = shortcutNeedsMod ? Boolean(hasMod && e.shiftKey) : hasMod;

    e.preventDefault();
    e.stopImmediatePropagation();
    void handleTranslateAndSend(attachedComposer, match.editor, match.payload, {
      isAlternateSend,
      ctrlKey: Boolean(e.ctrlKey),
      metaKey: Boolean(e.metaKey),
      shortcut,
    });
  }

  function onComposerClick(e) {
    const target = e.target instanceof Element ? e.target : null;
    if (!target || target.closest("[data-t3tb]")) return;
    const btn = target.closest("button");
    if (!btn) return;
    const sendBtn = findSendButton(attachedComposer);
    if (!sendBtn || btn !== sendBtn) return;

    const curSt = getCurrentThreadState(true, false);
    if (curSt?.translating) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }

    const match = shouldInterceptNow(attachedComposer);
    if (!match) return;

    e.preventDefault();
    e.stopImmediatePropagation();
    void handleTranslateAndSend(attachedComposer, match.editor, match.payload);
  }

  function onComposerSubmit(e) {
    const curSt = getCurrentThreadState(true, false);
    if (curSt?.translating) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    const match = shouldInterceptNow(attachedComposer);
    if (!match) return;

    e.preventDefault();
    e.stopImmediatePropagation();
    void handleTranslateAndSend(attachedComposer, match.editor, match.payload);
  }

  function detach() {
    if (attachedComposer) {
      attachedComposer.removeEventListener("keydown", onComposerKeyDown, true);
      attachedComposer.removeEventListener("click", onComposerClick, true);
      attachedComposer.removeEventListener("submit", onComposerSubmit, true);
      attachedComposer.removeEventListener("input", onComposerInput, true);
      attachedComposer = null;
    }
    if (barEl) {
      barEl.remove();
      barEl = null;
    }
    barHost = null;
    lastBarSig = "";
  }

  function attach() {
    if (disposed) return;
    const composer = typeof findComposer === "function" ? findComposer() : null;
    if (composer === attachedComposer) {
      // Re-attach bar if React remounted inner form
      if (barEl && !barEl.isConnected && composer) {
        barHost = findForm(composer) || composer;
        barHost.appendChild(barEl);
      }
      renderBar();
      return;
    }
    detach();
    if (!composer) return;
    attachedComposer = composer;
    composer.addEventListener("keydown", onComposerKeyDown, true);
    composer.addEventListener("click", onComposerClick, true);
    composer.addEventListener("submit", onComposerSubmit, true);
    composer.addEventListener("input", onComposerInput, true);

    // Append inside <form data-chat-composer-form="true"> at the bottom so we never shift
    // T3's `promptFromTop` measurement or prepend before React's first child!
    barHost = findForm(composer) || composer;
    barEl = document.createElement("div");
    barEl.className = "t3tb-composer-bar";
    barEl.setAttribute("data-t3tb", "composer-bar");
    barHost.appendChild(barEl);
    renderBar();
  }

  return {
    onThreadChange(nextThreadKey) {
      const prevKey = activeThreadKey;
      if (nextThreadKey === prevKey) return;
      activeThreadKey = nextThreadKey;

      const abortStaleNonDetached = (st) => {
        if (!st) return;
        if (st.translating && !st.hasDetachedSend) {
          cancelThreadTranslation(st);
        }
        if (!st.translating && st.lastError) {
          st.lastError = "";
          st.lastFailedText = "";
          st.lastSendIntent = null;
        }
      };

      abortStaleNonDetached(getThreadState(prevKey, false));
      if (prevKey === null) {
        abortStaleNonDetached(threadStates.get(DEFAULT_THREAD_STATE_KEY));
      }
      renderBar();
    },
    sync() {
      attach();
      renderBar();
    },
    dispose() {
      disposed = true;
      for (const st of threadStates.values()) {
        st.abortId += 1;
        st.translating = false;
        st.hasDetachedSend = false;
      }
      threadStates.clear();
      detach();
    },
  };
}
