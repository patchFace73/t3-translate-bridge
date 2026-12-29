import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { setImmediate as nextTurn, setTimeout as poll } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function waitFor(ready, description) {
  const deadline = performance.now() + 3000;
  while (!ready()) {
    if (performance.now() >= deadline) assert.fail(`Timed out waiting for ${description}`);
    await poll(5);
  }
}

function readyCard(row) {
  return row.querySelector('[data-t3tb="reply-card"]')?.getAttribute("data-state") === "ready";
}

function waitForEditorClosed(body) {
  return waitFor(() => !body.querySelector('[data-t3tb-action="save-provider"]'), "provider editor to close");
}

// Drain the controlled RPC, the composer's frame fallback, then its one-shot send bypass.
// Even cancellation checks must run after a mistaken deferred send would have fired.
async function settleComposer(t) {
  await nextTurn();
  t.mock.timers.runAll();
  await nextTurn();
  t.mock.timers.runAll();
}

test("native renderer-bundle.js compiles cleanly with zero host.* refs and server.mjs only uses node:*", async () => {
  const bundleSrc = await fs.readFile(path.join(rootDir, "dist/native/renderer-bundle.js"), "utf8");
  assert.doesNotMatch(bundleSrc, /^\s*(?:import|export)\s/m);
  assert.doesNotMatch(bundleSrc, /\bhost\.(?:storage|server|register|settings|t3|agent|dom)\b/);
  const compiled = new Function(bundleSrc);
  assert.equal(typeof compiled, "function");

  const serverSrc = await fs.readFile(path.join(rootDir, "server.mjs"), "utf8");
  const imports = [...serverSrc.matchAll(/^\s*import\s+.+\s+from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
  assert.ok(imports.length > 0);
  for (const spec of imports) {
    assert.ok(spec.startsWith("node:"), `Disallowed non-node import in server.mjs: ${spec}`);
  }
});

test("renderMarkdownInto renders headings without blank lines, mixed lists, and GFM tables safely", async () => {
  const [coreSrc, labelsSrc] = await Promise.all([
    fs.readFile(path.join(rootDir, "core.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/labels.js"), "utf8"),
  ]);

  const makeNode = (tag) => ({
    tagName: tag.toUpperCase(),
    className: "",
    style: {},
    children: [],
    _text: "",
    set textContent(v) {
      this._text = String(v);
      this.children = [];
    },
    get textContent() {
      return this.children.length
        ? this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("")
        : this._text;
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
  });

  const prevDoc = globalThis.document;
  globalThis.document = {
    documentElement: { lang: "zh-CN" },
    createElement: (tag) => makeNode(tag),
    createTextNode: (t) => String(t),
  };

  const disposables = [];
  try {
    const fn = new Function(`"use strict";\n${coreSrc}\n${labelsSrc}\nreturn { renderMarkdownInto };`);
    const { renderMarkdownInto } = fn();
    const container = makeNode("div");
    const md = [
      "### 标题紧跟正文",
      "步骤说明：",
      "- 第一项",
      "- 第二项",
      "",
      "| 列A | 列B |",
      "| --- | --- |",
      "| 值1 | `code` |",
    ].join("\n");

    renderMarkdownInto(container, md);
    const tags = container.children.map((c) => c.tagName);
    assert.deepEqual(tags, ["H3", "P", "UL", "DIV"]);
    assert.equal(container.children[0].textContent, "标题紧跟正文");
    assert.equal(container.children[2].children.length, 2);
    const table = container.children[3].children[0];
    assert.equal(table.tagName, "TABLE");
    assert.equal(table.children[0].tagName, "THEAD");
    assert.equal(table.children[1].tagName, "TBODY");
    assert.equal(table.children[1].children[0].children[1].children[0].tagName, "CODE");
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test("assistant-meta excluded from message selector & TipTap preserves @file/$skill chips", async () => {
  const [coreSrc, labelsSrc, composerSrc, messagesSrc] = await Promise.all([
    fs.readFile(path.join(rootDir, "core.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/labels.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/composer.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/messages.js"), "utf8"),
  ]);

  assert.match(messagesSrc, /data-timeline-row-kind="message"\]\[data-message-role/);
  assert.match(messagesSrc, /if \(rowKind && rowKind !== "message"\) continue;/);

  const mentionNode = {
    isText: false,
    isInline: true,
    isAtom: true,
    type: { name: "mention" },
    attrs: { label: "@src/auth.ts" },
  };
  const secondChip = {
    isText: false,
    isInline: true,
    isAtom: true,
    type: { name: "skill" },
    attrs: { label: "/review" },
  };
  const makePara = (children) => ({
    isTextblock: true,
    children,
    forEach(cb) {
      children.forEach(cb);
    },
  });
  let dispatchedNodes = null;
  const fakeTipTap = {
    state: {
      doc: {
        content: { size: 42 },
        forEach(cb) {
          cb(makePara([mentionNode, { isText: true, text: " 帮我修复这里的 401 登录问题 " }, secondChip]));
        },
      },
      schema: {
        text: (s) => ({ isText: true, text: s }),
        nodes: { paragraph: { create: (_attrs, content = []) => makePara(content) } },
      },
      tr: { replaceWith: (_from, _to, nodes) => ({ nodes }) },
    },
    view: {
      dispatch: (tr) => {
        dispatchedNodes = tr.nodes;
      },
    },
  };

  let translatedPayloadSent = "";
  let capturedKeydown = null;
  let sendClicked = false;
  const fakeEditorEl = { editor: fakeTipTap, focus: () => {} };
  const fakeSendBtn = {
    type: "submit",
    disabled: false,
    closest: () => null,
    getAttribute: () => "Submit message",
    textContent: "",
    click: () => {
      sendClicked = true;
    },
  };
  const fakeForm = {
    appendChild: () => {},
    querySelectorAll: (sel) => (sel.includes('type="submit"') ? [fakeSendBtn] : []),
  };
  const fakeComposer = {
    addEventListener: (ev, handler) => {
      if (ev === "keydown") capturedKeydown = handler;
    },
    removeEventListener: () => {},
    querySelector: (sel) => {
      if (sel.includes("form")) return fakeForm;
      if (sel.includes("composer-editor")) return fakeEditorEl;
      return null;
    },
    querySelectorAll: () => [],
  };

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevEl = globalThis.Element;
  globalThis.Element = Object;
  globalThis.document = {
    documentElement: { lang: "zh-CN" },
    createElement: () => ({
      className: "",
      hidden: false,
      textContent: "",
      setAttribute: () => {},
      removeAttribute: () => {},
      appendChild: () => {},
      remove: () => {},
    }),
    querySelector: () => null,
  };
  globalThis.window = {};
  const disposables = [];
  try {
    const fn = new Function(`"use strict";\n${coreSrc}\n${labelsSrc}\n${composerSrc}\nreturn { createComposerController };`);
    const { createComposerController } = fn();
    const ctrl = createComposerController({
      client: {
        getCachedCatalog: () => null,
        rememberPromptLocal: () => {},
        translatePrompt: async (text) => {
          translatedPayloadSent = text;
          return { translated: "Please fix the 401 login issue in [[T3_REF_0]]" };
        },
      },
      getSettings: () => ({ mode: "bilingual", translatePrompt: true, driverScope: "claude", showComposerBar: false }),
      updateSettings: () => {},
      getChatContext: () => ({ driver: "claudeAgent", isExistingThread: false }),
      findComposer: () => fakeComposer,
      openSettings: () => {},
    });
    ctrl.sync();
    assert.equal(typeof capturedKeydown, "function");

    let prevented = false;
    capturedKeydown({
      key: "Enter",
      shiftKey: false,
      altKey: false,
      isComposing: false,
      keyCode: 13,
      preventDefault: () => {
        prevented = true;
      },
      stopImmediatePropagation: () => {},
    });
    assert.equal(prevented, true);

    await waitFor(() => sendClicked, "TipTap send");
    assert.match(translatedPayloadSent, /\[\[T3_REF_0\]\]/);
    assert.match(translatedPayloadSent, /\[\[T3_REF_1\]\]/);
    assert.ok(Array.isArray(dispatchedNodes) && dispatchedNodes.length === 1);
    const children = dispatchedNodes[0].children;
    assert.ok(children.includes(mentionNode));
    assert.ok(children.includes(secondChip));
    assert.equal(sendClicked, true);
    ctrl.dispose();
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevEl === undefined) delete globalThis.Element;
    else globalThis.Element = prevEl;
  }
});

test("unclosed code fence, nested bulletList, T3 marks/chips, mod-enter-multiline, visible-only scan & GFM pipes", async () => {
  const [coreSrc, labelsSrc, composerSrc, messagesSrc] = await Promise.all([
    fs.readFile(path.join(rootDir, "core.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/labels.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/composer.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/messages.js"), "utf8"),
  ]);

  const makeNode = (tag) => ({
    tagName: tag.toUpperCase(),
    className: "",
    style: {},
    children: [],
    _text: "",
    set textContent(v) {
      this._text = String(v);
      this.children = [];
    },
    get textContent() {
      return this.children.length
        ? this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("")
        : this._text;
    },
    appendChild(c) {
      this.children.push(c);
      return c;
    },
    setAttribute() {},
    removeAttribute() {},
    remove() {},
  });

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevEl = globalThis.Element;
  globalThis.Element = Object;
  globalThis.document = {
    documentElement: { lang: "zh-CN" },
    createElement: (t) => makeNode(t),
    createTextNode: (t) => String(t),
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  const disposables = [];
  try {
    // 1. labels.js: escaped pipes & backtick union types + bold wrapping code with '*'
    const lblFn = new Function(`"use strict";\n${coreSrc}\n${labelsSrc}\nreturn { renderMarkdownInto };`);
    const { renderMarkdownInto } = lblFn();
    const wrap = makeNode("div");
    renderMarkdownInto(
      wrap,
      "| 字段 | 类型 |\n| --- | --- |\n| **修复 `char *p`** | `\"a\" | \"b\"` |\n###### H6标题",
    );
    const table = wrap.children[0].children[0];
    const rowCells = table.children[1].children[0].children;
    assert.equal(rowCells.length, 2);
    assert.equal(rowCells[0].children[0].tagName, "STRONG");
    assert.equal(rowCells[0].children[0].children[1].textContent, "char *p");
    assert.equal(wrap.children[1].tagName, "H6");

    // 2. composer.js: Ctrl+Enter on 2-line ZH in mod-enter-multiline -> 1-line EN uses sendBtn.click()
    let shortcutSetting = "mod-enter-multiline";
    globalThis.window = {
      HTMLTextAreaElement: { prototype: {} },
      localStorage: {
        getItem: (k) => (k === "t3code:client-settings:v1" ? JSON.stringify({ sendShortcut: shortcutSetting }) : null),
      },
    };
    let kd = null;
    let sendBtnClicked = 0;
    let editorKeyDispatched = 0;
    const fakeTa = {
      tagName: "TEXTAREA",
      value: "请修复登录超时问题，\n并补一个单元测试。",
      focus: () => {},
      dispatchEvent: (ev) => {
        if (ev?.type === "keydown") editorKeyDispatched += 1;
      },
    };
    const fakeSendBtn = {
      disabled: false,
      closest: () => null,
      getAttribute: () => "Send",
      textContent: "Send",
      click: () => {
        sendBtnClicked += 1;
      },
    };
    const fakeForm = {
      appendChild: () => {},
      querySelectorAll: (sel) => (sel.includes('type="submit"') ? [fakeSendBtn] : []),
    };
    const fakeComposer = {
      addEventListener: (ev, h) => {
        if (ev === "keydown") kd = h;
      },
      removeEventListener: () => {},
      appendChild: () => {},
      querySelector: (sel) => {
        if (sel.includes("form")) return fakeForm;
        if (sel.includes("textarea")) return fakeTa;
        return null;
      },
      querySelectorAll: () => [],
    };
    const compFn = new Function(`"use strict";\n${coreSrc}\n${labelsSrc}\n${composerSrc}\nreturn { createComposerController };`);
    const { createComposerController } = compFn();
    const ctrl = createComposerController({
      client: {
        getCachedCatalog: () => null,
        rememberPromptLocal: () => {},
        translatePrompt: async () => ({
          translated: "Please fix the login timeout issue and add a unit test.",
        }),
      },
      getSettings: () => ({ mode: "bilingual", translatePrompt: true, driverScope: "claude", showComposerBar: false }),
      updateSettings: () => {},
      getChatContext: () => ({ overlayActive: true, driver: "claudeAgent" }),
      findComposer: () => fakeComposer,
      openSettings: () => {},
    });
    ctrl.sync();

    let ctrlEnterPrevented = false;
    kd({
      key: "Enter",
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      repeat: false,
      isComposing: false,
      keyCode: 13,
      preventDefault: () => {
        ctrlEnterPrevented = true;
      },
      stopImmediatePropagation: () => {},
    });
    assert.equal(ctrlEnterPrevented, true);
    await waitFor(() => sendBtnClicked > 0, "multiline submit");
    assert.equal(sendBtnClicked, 1);
    assert.equal(editorKeyDispatched, 0);

    // 3. Plain enter mode must NOT intercept Ctrl+Shift+Enter
    shortcutSetting = "enter";
    fakeTa.value = "请修复这个报错";
    let shiftModPrevented = false;
    kd({
      key: "Enter",
      ctrlKey: true,
      metaKey: false,
      shiftKey: true,
      altKey: false,
      repeat: false,
      isComposing: false,
      keyCode: 13,
      preventDefault: () => {
        shiftModPrevented = true;
      },
      stopImmediatePropagation: () => {},
    });
    assert.equal(shiftModPrevented, false);
    ctrl.dispose();

    // 4. messages.js: visible-only scan (offscreen history messages must NOT trigger translateReply)
    let timelineScanned = false;
    globalThis.document.body = {
      querySelectorAll() {
        timelineScanned = true;
        return [];
      },
    };
    let replyCalls = 0;
    const msgFn = new Function(`"use strict";\n${coreSrc}\n${labelsSrc}\n${messagesSrc}\nreturn { createMessagesController };`);
    const { createMessagesController } = msgFn();
    const mCtrl = createMessagesController({
      client: {
        getPromptLocal: () => null,
        lookupPrompt: async () => ({}),
        translateReply: async () => {
          replyCalls += 1;
          return { translation: { whole: "译文" } };
        },
      },
      getSettings: () => ({ mode: "bilingual", translateReply: true, driverScope: "claude" }),
      getChatContext: () => ({
        overlayActive: true,
        driver: "claudeAgent",
        working: false,
        messages: [
          { id: "m1", role: "assistant", text: "This is offscreen history message one.", streaming: false },
        ],
      }),
      findComposer: () => null,
      openSettings: () => {},
      readRowMessage: () => null,
    });
    mCtrl.sync();
    await waitFor(() => timelineScanned, "offscreen history scan");
    assert.equal(replyCalls, 0);
    mCtrl.dispose();
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevEl === undefined) delete globalThis.Element;
    else globalThis.Element = prevEl;
  }
});

test("Native review regressions: React 19 double-buffered Fiber, non-app window guard, composer bar node stability, modal blur re-entrancy, and translateReply=false", async () => {
  const [coreSrc, labelsSrc, composerSrc, messagesSrc, settingsSrc, entrySrc] = await Promise.all([
    fs.readFile(path.join(rootDir, "core.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/labels.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/composer.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/messages.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/native-settings.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/native-entry.js"), "utf8"),
  ]);

  // 1. P0 React 19 double-buffered Fiber: even commit lives on fiber.alternate (rootB === stateNode.current)
  // Extract resolveCurrentFiber & readFiberRowMessage / readFiberChatContext via clean VM evaluation
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevEl = globalThis.Element;
  globalThis.Element = Object;

  const makeMockEl = (tag) => {
    const attrs = new Map();
    const listeners = new Map();
    const node = {
      tagName: String(tag).toUpperCase(),
      className: "",
      hidden: false,
      isConnected: true,
      children: [],
      parentElement: null,
      _text: "",
      _value: "",
      scrollTop: 0,
      selectionStart: 0,
      selectionEnd: 0,
      set value(v) {
        this._value = String(v ?? "");
      },
      get value() {
        return this._value;
      },
      set textContent(v) {
        // Simulate Chromium firing synchronous blur when clearing a container holding document.activeElement
        if (String(v) === "" && globalThis.document?.activeElement && this.contains(globalThis.document.activeElement)) {
          const active = globalThis.document.activeElement;
          globalThis.document.activeElement = null;
          active.dispatchEvent({ type: "blur", target: active });
        }
        this._text = String(v);
        this.children = [];
      },
      get textContent() {
        return this.children.length
          ? this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("")
          : this._text;
      },
      appendChild(c) {
        if (c && typeof c === "object") c.parentElement = this;
        this.children.push(c);
        return c;
      },
      remove() {
        if (this.parentElement) {
          this.parentElement.children = this.parentElement.children.filter((x) => x !== this);
          this.parentElement = null;
        }
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === "id") this.id = String(v);
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      removeEventListener(ev, fn) {
        const arr = listeners.get(ev);
        if (arr) listeners.set(ev, arr.filter((x) => x !== fn));
      },
      dispatchEvent(ev) {
        for (const fn of listeners.get(ev.type) || []) fn(ev);
      },
      contains(target) {
        if (target === this) return true;
        for (const c of this.children) {
          if (c && typeof c === "object" && c.contains?.(target)) return true;
        }
        return false;
      },
      querySelector(sel) {
        const m = sel.match(/^\[data-t3tb-field="([^"]+)"\]$/);
        const matchFn = (n) => {
          if (m) return n.getAttribute?.("data-t3tb-field") === m[1];
          return false;
        };
        const walk = (cur) => {
          for (const c of cur.children) {
            if (c && typeof c === "object") {
              if (matchFn(c)) return c;
              const hit = walk(c);
              if (hit) return hit;
            }
          }
          return null;
        };
        return walk(this);
      },
      focus() {
        if (globalThis.document) globalThis.document.activeElement = this;
      },
      setSelectionRange(s, e) {
        this.selectionStart = s;
        this.selectionEnd = e;
      },
    };
    return node;
  };

  const disposables = [];
  try {
    // Test A: Non-app window (no __t3tbBridge & no desktopBridge) must exit without mounting styles
    let styleMounted = false;
    globalThis.document = {
      documentElement: { lang: "zh", appendChild: () => { styleMounted = true; } },
      head: { appendChild: () => { styleMounted = true; } },
      body: makeMockEl("body"),
      getElementById: () => null,
      createElement: (t) => makeMockEl(t),
      createTextNode: (t) => String(t),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    globalThis.window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      location: { hash: "", pathname: "/" },
    };
    const nonAppFn = new Function(
      `"use strict";\n${coreSrc}\n${labelsSrc}\n${entrySrc}\nstartNativeTranslateBridge(".x{}");`,
    );
    nonAppFn();
    assert.equal(styleMounted, false, "Non-T3 preview/popup window without preload bridge must NOT inject styles");

    // Test B: React 19 double-buffered Fiber resolution (even commit on alternate!)
    const stateNode = { current: null };
    const rootA = { tag: 3, return: null, stateNode, child: null, sibling: null, alternate: null };
    const rootB = { tag: 3, return: null, stateNode, child: null, sibling: null, alternate: rootA };
    rootA.alternate = rootB;
    stateNode.current = rootB; // Even commit: rootB is CURRENT!

    const parentRowA = {
      tag: 0,
      return: rootA,
      memoizedProps: { row: { kind: "message", message: { id: "m1", role: "assistant", text: "Partial...", streaming: true } } },
      child: null,
      sibling: null,
      alternate: null,
    };
    const parentRowB = {
      tag: 0,
      return: rootB,
      memoizedProps: { row: { kind: "message", message: { id: "m1", role: "assistant", text: "Complete finalized English reply.", streaming: false } } },
      child: null,
      sibling: null,
      alternate: parentRowA,
    };
    parentRowA.alternate = parentRowB;
    rootA.child = parentRowA;
    rootB.child = parentRowB;

    // Simulate React sharing parentRowB as .return for both host fibers while div.__reactFiber$ still points to stale hostA!
    const hostA = { tag: 5, return: parentRowA, child: null, sibling: null, alternate: null };
    const hostB = { tag: 5, return: parentRowB, child: null, sibling: null, alternate: hostA };
    hostA.alternate = hostB;
    parentRowA.child = hostA;
    parentRowB.child = hostB;

    const fakeRowEl = { __reactFiber$abc123: hostA };

    // Extract inner helpers by wrapping entrySrc in a test harness that inspects resolveCurrentFiber via messagesController
    const inspectFiberFn = new Function(
      "fakeRowEl",
      `"use strict";\n${coreSrc}\n${labelsSrc}\n` +
        entrySrc.replace(
          "function startNativeTranslateBridge(injectedCssText) {",
          "function startNativeTranslateBridge(injectedCssText) {\n  if (injectedCssText === '__TEST_EXTRACT__') return { getReactFiber, readFiberRowMessage };",
        ) +
        `\nconst h = startNativeTranslateBridge('__TEST_EXTRACT__'); return h.readFiberRowMessage(fakeRowEl);`,
    );
    globalThis.window.__t3tbBridge = { call: async () => ({}) };
    const resolvedMsg = inspectFiberFn(fakeRowEl);
    assert.equal(resolvedMsg.streaming, false, "Even-commit FiberB must be selected over stale initial FiberA");
    assert.equal(resolvedMsg.text, "Complete finalized English reply.");

    // Test C: Composer bar does NOT destroy/recreate button DOM nodes when state is unchanged across sync() calls
    const formEl = makeMockEl("form");
    formEl.matches = (s) => s.includes("form");
    formEl.querySelector = () => null;
    formEl.querySelectorAll = () => [];
    const compFn = new Function(`"use strict";\n${coreSrc}\n${labelsSrc}\n${composerSrc}\nreturn { createComposerController };`);
    const { createComposerController } = compFn();
    const cCtrl = createComposerController({
      client: { getCachedCatalog: () => null },
      getSettings: () => ({ mode: "bilingual", translatePrompt: true, driverScope: "claude", showComposerBar: true }),
      updateSettings: () => {},
      getChatContext: () => ({ overlayActive: true, driver: "claudeAgent" }),
      findComposer: () => formEl,
      openSettings: () => {},
    });
    disposables.push(cCtrl);
    cCtrl.sync();
    const bar = formEl.children.find((c) => c.getAttribute("data-t3tb") === "composer-bar");
    assert.ok(bar && bar.children.length === 2);
    const firstLeftChild = bar.children[0];
    disposables.push(cCtrl);
    cCtrl.sync();
    disposables.push(cCtrl);
    cCtrl.sync();
    assert.equal(bar.children[0], firstLeftChild, "Unchanged composer bar must keep exact button DOM nodes intact");
    cCtrl.dispose();

    // Test D: Settings modal renderModalBody() must NOT duplicate sections or lose focus when async refresh clears focused input
    const bodyEl = makeMockEl("body");
    globalThis.document.body = bodyEl;
    let storedSettings = { mode: "bilingual", targetLang: "Simplified Chinese", ompAgentDir: "", bridgeUrl: "http://127.0.0.1:18923", extraBodyJson: "", enabledDrivers: ["claude"], driverScope: "claude", transportMode: "auto", translatePrompt: true, translateReply: true, disableThinking: true, skipThoughtBubbles: true, showComposerBar: true, order: "original-first", providerId: "", modelId: "", fallbackProviderId: "", fallbackModelId: "" };
    const subs = new Set();
    let resolveOmp = null;
    const modalFn = new Function(`"use strict";\n${coreSrc}\n${labelsSrc}\n${settingsSrc}\nreturn { createNativeSettingsUI };`);
    const { createNativeSettingsUI } = modalFn();
    const sUi = createNativeSettingsUI({
      client: {
        getCachedCatalog: () => null,
        getActiveTransport: () => "ipc",
        getProviders: () => new Promise((r) => { resolveOmp = r; }),
        getOmpProviders: () => new Promise((r) => { resolveOmp = r; }),
        getCacheStats: async () => ({ replyEntries: 1, promptEntries: 1 }),
      },
      getSettings: () => storedSettings,
      updateSettings: (patch) => {
        storedSettings = { ...storedSettings, ...patch };
        for (const fn of subs) fn();
      },
      subscribeSettings: (fn) => {
        subs.add(fn);
        return () => subs.delete(fn);
      },
    });
    sUi.open();
    const backdrop = bodyEl.children[0];
    const modalBody = backdrop.children[0].children[1];
    assert.equal(modalBody.children.length, 4);
    const targetInput = modalBody.querySelector('[data-t3tb-field="targetLang"]');
    assert.ok(targetInput);
    targetInput.focus();
    // User types unsaved value in targetLang input while refreshProviders is still in-flight
    targetInput.value = "Traditional Chinese";
    targetInput.dispatchEvent({ type: "input", target: targetInput });
    // Now async refreshProviders completes -> triggers renderModalBody() while input is focused!
    resolveOmp({ configPath: "/tmp/providers.json", source: "plugin-config", providers: [], defaultSelection: { providerId: "", modelId: "" }, warnings: [] });
    await waitFor(() => modalBody.querySelector('[data-t3tb-field="targetLang"]') !== targetInput, "refreshed modal");
    assert.equal(modalBody.children.length, 4, "Re-render during focused input must NOT duplicate modal sections via blur re-entrancy");
    assert.equal(globalThis.document.activeElement?.getAttribute?.("data-t3tb-field"), "targetLang", "Focus must be restored to targetLang input");
    assert.equal(globalThis.document.activeElement?.value, "Traditional Chinese", "In-progress draft must be preserved");
    sUi.dispose();

    // Test E: messages.js translateReply=false removes existing reply card and skips scheduling
    let trCalls = 0;
    const msgFn = new Function(`"use strict";\n${coreSrc}\n${labelsSrc}\n${messagesSrc}\nreturn { createMessagesController };`);
    const { createMessagesController } = msgFn();
    const fakeCard = makeMockEl("div");
    fakeCard.setAttribute("data-t3tb", "reply-card");
    const fakeRow = makeMockEl("div");
    fakeRow.setAttribute("data-timeline-row-kind", "message");
    fakeRow.setAttribute("data-message-role", "assistant");
    fakeRow.setAttribute("data-message-id", "a1");
    fakeRow.appendChild(fakeCard);
    fakeRow.closest = () => null;
    fakeRow.querySelector = (sel) => (sel.includes("reply-card") ? fakeCard : null);
    const prevQsa = globalThis.document.querySelectorAll;
    const prevQs = globalThis.document.querySelector;
    globalThis.document.querySelector = (sel) => (sel.includes("conversation") ? { querySelectorAll: () => [fakeRow] } : null);
    globalThis.document.querySelectorAll = () => [];
    const mCtrl2 = createMessagesController({
      client: {
        getPromptLocal: () => null,
        lookupPrompt: async () => ({}),
        translateReply: async () => {
          trCalls += 1;
          return { translation: { whole: "译" } };
        },
      },
      getSettings: () => ({ mode: "bilingual", translateReply: false, driverScope: "claude" }),
      getChatContext: () => ({ overlayActive: true, driver: "claudeAgent", working: false, messages: [] }),
      findComposer: () => null,
      openSettings: () => {},
      readRowMessage: () => ({ id: "a1", role: "assistant", text: "This is a finalized English reply.", streaming: false }),
    });
    mCtrl2.sync();
    await waitFor(() => !fakeRow.children.includes(fakeCard), "disabled translation cleanup");
    assert.equal(trCalls, 0, "translateReply=false must NOT schedule any reply translation");
    assert.equal(fakeRow.children.includes(fakeCard), false, "translateReply=false must remove existing reply card");
    mCtrl2.dispose();
    globalThis.document.querySelectorAll = prevQsa;
    globalThis.document.querySelector = prevQs;
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevEl === undefined) delete globalThis.Element;
    else globalThis.Element = prevEl;
  }
});

test("Pass-7 T3 0.1.17 runtime regressions: live <eM> draft model, resting/zh queue send button, k2 footer card placement, multiline chip cache, body-null guard & general switch mode restore", async () => {
  const [coreSrc, labelsSrc, composerSrc, messagesSrc, settingsSrc, entrySrc] = await Promise.all([
    fs.readFile(path.join(rootDir, "core.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/labels.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/composer.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/messages.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/native-settings.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/native-entry.js"), "utf8"),
  ]);

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevEl = globalThis.Element;
  globalThis.Element = Object;

  const makeMockEl = (tag) => {
    const attrs = new Map();
    const listeners = new Map();
    const classes = new Set();
    const node = {
      tagName: String(tag).toUpperCase(),
      className: "",
      hidden: false,
      isConnected: true,
      children: [],
      parentElement: null,
      _text: "",
      classList: {
        toggle: (cls, force) => {
          if (force === undefined) {
            if (classes.has(cls)) classes.delete(cls);
            else classes.add(cls);
          } else if (force) classes.add(cls);
          else classes.delete(cls);
        },
        remove: (cls) => classes.delete(cls),
        contains: (cls) => classes.has(cls),
      },
      set textContent(v) {
        this._text = String(v);
        this.children = [];
      },
      get textContent() {
        return this.children.length
          ? this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("")
          : this._text;
      },
      appendChild(c) {
        if (c && typeof c === "object") c.parentElement = this;
        this.children.push(c);
        return c;
      },
      after(sibling) {
        if (!this.parentElement) return;
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) {
          sibling.parentElement = this.parentElement;
          this.parentElement.children.splice(idx + 1, 0, sibling);
        }
      },
      remove() {
        if (this.parentElement) {
          this.parentElement.children = this.parentElement.children.filter((x) => x !== this);
          this.parentElement = null;
        }
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === "id") this.id = String(v);
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      hasAttribute(k) {
        return attrs.has(k);
      },
      removeAttribute(k) {
        attrs.delete(k);
        if (k === "id") delete this.id;
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      removeEventListener(ev, fn) {
        const arr = listeners.get(ev);
        if (arr) listeners.set(ev, arr.filter((x) => x !== fn));
      },
      dispatchEvent(ev) {
        for (const fn of listeners.get(ev.type) || []) fn(ev);
      },
      contains(target) {
        if (target === this) return true;
        for (const c of this.children) {
          if (c && typeof c === "object" && c.contains?.(target)) return true;
        }
        return false;
      },
      closest() {
        return null;
      },
      cloneNode() {
        const c = makeMockEl(this.tagName);
        c._text = this._text;
        for (const [k, v] of attrs.entries()) c.setAttribute(k, v);
        for (const ch of this.children) {
          c.appendChild(typeof ch === "string" ? ch : ch.cloneNode(true));
        }
        return c;
      },
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] || null;
      },
      querySelectorAll(sel) {
        const out = [];
        const parts = sel.split(",").map((s) => s.trim());
        const matchesOne = (n, p) => {
          const clean = p.replace(/^:scope\s*>\s*/, "");
          if (clean === "h3") return n.tagName === "H3";
          if (clean === "p") return n.tagName === "P";
          if (clean === "input") return n.tagName === "INPUT";
          if (clean === "button") return n.tagName === "BUTTON";
          if (clean === "textarea") return n.tagName === "TEXTAREA";
          if (clean === "input") return n.tagName === "INPUT";
          if (clean === "select") return n.tagName === "SELECT";
          if (clean === "form") return n.tagName === "FORM";
          if (clean === ".t3tb-card-badge") return n.className === "t3tb-card-badge";
          if (clean === ".t3tb-card-body") return n.className === "t3tb-card-body";
          const attrVal = clean.match(/^(?:[a-z0-9]+)?\[([^=\]]+)="([^"]+)"\]$/i);
          if (attrVal) {
            const tagPrefix = clean.match(/^([a-z0-9]+)\[/i)?.[1];
            if (tagPrefix && n.tagName !== tagPrefix.toUpperCase()) return false;
            return n.getAttribute?.(attrVal[1]) === attrVal[2];
          }
          const attrOnly = clean.match(/^\[([^=\]]+)\]$/);
          if (attrOnly) return n.hasAttribute?.(attrOnly[1]);
          return false;
        };
        const directOnly = parts.every((p) => p.startsWith(":scope >"));
        const walk = (cur, depth) => {
          for (const c of cur.children) {
            if (!c || typeof c !== "object") continue;
            if (parts.some((p) => matchesOne(c, p))) out.push(c);
            if (!directOnly) walk(c, depth + 1);
          }
        };
        walk(this, 0);
        return out;
      },
    };
    return node;
  };

  const disposables = [];
  try {
    globalThis.window = {
      __t3tbBridge: { call: async () => ({}) },
      addEventListener: () => {},
      removeEventListener: () => {},
      location: { hash: "", pathname: "/" },
      localStorage: (() => {
        const m = new Map();
        return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
      })(),
    };
    globalThis.document = {
      documentElement: { lang: "zh" },
      body: makeMockEl("body"),
      createElement: (t) => makeMockEl(t),
      createTextNode: (t) => String(t),
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    // 1. P0: Live <eM> child Fiber overrides outer _M project default (Codex -> Claude) AND DOM fallback detects "Sonnet 4.6"
    const extractHelpers = new Function(
      `"use strict";\n${coreSrc}\n${labelsSrc}\n` +
        entrySrc.replace(
          "function startNativeTranslateBridge(injectedCssText) {",
          "function startNativeTranslateBridge(injectedCssText) {\n  if (injectedCssText === '__EXTRACT_P7__') return { resolveCurrentFiber, readFiberChatContext, inferDriverFromComposerDom };",
        ) +
        `\nreturn startNativeTranslateBridge('__EXTRACT_P7__');`,
    );
    const helpers = extractHelpers();

    const controlsEl = makeMockEl("div");
    controlsEl.setAttribute("data-chat-composer-controls", "footer");
    const eMFiber = {
      tag: 0,
      memoizedProps: {
        selectedProvider: "claudeAgent",
        selectedInstanceId: "claude-inst-1",
        selectedModel: "claude-sonnet-4-6",
        selectedModelSelection: { instanceId: "claude-inst-1", model: "claude-sonnet-4-6" },
      },
      child: null,
      sibling: null,
    };
    const ctxProviderFiber = { tag: 10, memoizedProps: {}, child: eMFiber, sibling: null };
    controlsEl.__reactFiber$test = { tag: 5, memoizedProps: {}, child: ctxProviderFiber, sibling: null };

    const draftForm = makeMockEl("form");
    draftForm.setAttribute("data-chat-composer-form", "true");
    draftForm.matches = (s) => s.includes("form");
    draftForm.appendChild(controlsEl);
    // Outer _M props still point at Codex project default (simulating new draft switched to Claude!)
    const outerMFiber = {
      tag: 0,
      memoizedProps: {
        environmentId: "env-1",
        draftId: "draft-1",
        activeThreadId: null,
        activeProjectDefaultModelSelection: { instanceId: "codex-inst-1", model: "gpt-5.4" },
        providerStatuses: [
          { instanceId: "codex-inst-1", driver: "codex" },
          { instanceId: "claude-inst-1", driver: "claudeAgent" },
        ],
        settings: { sendShortcut: "enter" },
      },
      return: null,
    };
    draftForm.__reactFiber$test = { tag: 5, memoizedProps: {}, return: outerMFiber };

    const draftCtx = helpers.readFiberChatContext(draftForm);
    assert.equal(draftCtx.driver, "claude", "Live <eM> selectedProvider must win over stale project default");
    assert.equal(draftCtx.model, "claude-sonnet-4-6");

    // DOM fallback: model button says "Sonnet 4.6" (no "claude" word) + ignores our own [data-t3tb] text
    const fallbackComposer = makeMockEl("form");
    const restingCtrl = makeMockEl("div");
    restingCtrl.setAttribute("data-chat-composer-resting-controls", "true");
    restingCtrl.textContent = "Sonnet 4.6";
    const ownBar = makeMockEl("div");
    ownBar.setAttribute("data-t3tb", "composer-bar");
    ownBar.textContent = "codex";
    fallbackComposer.appendChild(restingCtrl);
    fallbackComposer.appendChild(ownBar);
    assert.equal(helpers.inferDriverFromComposerDom(fallbackComposer), "claude");

    // 2. P1: React 19.3.0 resolveCurrentFiber `!s` branch does NOT desynchronize n & r
    const rootState = { current: null };
    const rootA = { tag: 3, return: null, stateNode: rootState, child: null, sibling: null, alternate: null };
    const rootB = { tag: 3, return: null, stateNode: rootState, child: null, sibling: null, alternate: rootA };
    rootA.alternate = rootB;
    rootState.current = rootB;
    const newlyMountedParent = { tag: 0, return: rootB, child: null, sibling: null, alternate: null }; // s === null!
    const leafA = { tag: 5, return: newlyMountedParent, child: null, sibling: null, alternate: null };
    const leafB = { tag: 5, return: newlyMountedParent, child: null, sibling: null, alternate: leafA };
    leafA.alternate = leafB;
    assert.equal(helpers.resolveCurrentFiber(leafA), leafA, "Newly mounted parent on current rootB resolves cleanly");

    // 3. P1 & P2: Resting inline send button (`type="button"`, `aria-label="加入队列"`) + multiline chip + 4-backtick codeBlock fence
    const chip0 = { isText: false, isInline: true, isAtom: true, type: { name: "composer-mention" }, attrs: { source: "@src/auth.ts" } };
    const chip1 = { isText: false, isInline: true, isAtom: true, type: { name: "composer-skill" }, attrs: { skillName: "review" } };
    const makeNodeObj = (typeName, attrs, children, textContent = "") => ({
      type: { name: typeName },
      attrs,
      isTextblock: typeName === "paragraph",
      textContent,
      children,
      forEach(cb) {
        (children || []).forEach(cb);
      },
    });
    const fakeTT = {
      state: {
        doc: {
          content: { size: 50 },
          forEach(cb) {
            cb(makeNodeObj("paragraph", {}, [chip0, { isText: true, text: " 请检查这里" }]));
            cb(makeNodeObj("paragraph", {}, [{ isText: true, text: "并执行 " }, chip1]));
            cb(makeNodeObj("codeBlock", { language: "md", fence: "````" }, [], "```js\n1\n```"));
          },
        },
        schema: {
          text: (s) => ({ isText: true, text: s }),
          nodes: { paragraph: { create: (_a, c = []) => makeNodeObj("paragraph", {}, c) } },
        },
        tr: { replaceWith: (_f, _t, nodes) => ({ nodes }) },
      },
      view: { dispatch: () => {} },
    };
    let capturedRawSent = "";
    let rememberedPair = null;
    let restingBtnClicked = 0;
    let clickHandler = null;
    const restingBtn = makeMockEl("button");
    restingBtn.setAttribute("type", "button");
    restingBtn.setAttribute("data-chat-composer-transition-actions", "true");
    restingBtn.setAttribute("aria-label", "加入队列");
    restingBtn.disabled = false;
    restingBtn.closest = (sel) => (sel === "button" ? restingBtn : null);
    restingBtn.click = () => {
      restingBtnClicked += 1;
    };
    const fakeEditor = { editor: fakeTT, focus: () => {} };
    const restingForm = makeMockEl("form");
    restingForm.matches = (s) => s.includes("form");
    restingForm.appendChild(restingBtn);
    const origQsa = restingForm.querySelectorAll.bind(restingForm);
    restingForm.querySelectorAll = (sel) => origQsa(sel);
    const origQs = restingForm.querySelector.bind(restingForm);
    restingForm.querySelector = (sel) => (sel.includes("composer-editor") ? fakeEditor : origQs(sel));
    const origAddEv = restingForm.addEventListener.bind(restingForm);
    restingForm.addEventListener = (ev, fn) => {
      if (ev === "click") clickHandler = fn;
      origAddEv(ev, fn);
    };

    const compFn = new Function(`"use strict";\n${coreSrc}\n${labelsSrc}\n${composerSrc}\nreturn { createComposerController };`);
    const { createComposerController } = compFn();
    const cCtrl = createComposerController({
      client: {
        getCachedCatalog: () => null,
        rememberPromptLocal: (orig, eng) => {
          rememberedPair = { orig, eng };
        },
        translatePrompt: async (text) => {
          capturedRawSent = text;
          // Model intentionally drops [[T3_REF_1]] while keeping multiline structure
          return { translated: "Please check [[T3_REF_0]]\nand run tests." };
        },
      },
      getSettings: () => ({ mode: "bilingual", translatePrompt: true, driverScope: "claude", showComposerBar: false }),
      updateSettings: () => {},
      getChatContext: () => ({ overlayActive: true, driver: "claude" }),
      findComposer: () => restingForm,
      openSettings: () => {},
    });
    disposables.push(cCtrl);
    cCtrl.sync();
    let clickPrevented = false;
    clickHandler({
      target: restingBtn,
      preventDefault: () => {
        clickPrevented = true;
      },
      stopImmediatePropagation: () => {},
    });
    assert.equal(clickPrevented, true, "Resting inline '加入队列' button must be intercepted");
    await waitFor(() => restingBtnClicked > 0, "queue send");
    assert.match(capturedRawSent, /````md\n```js\n1\n```\n````/, "4-backtick codeBlock fence must be preserved");
    assert.equal(restingBtnClicked, 1, "Resting send button must be clicked after translation");
    assert.ok(rememberedPair, "rememberPromptLocal must be called for chip prompts");
    assert.ok(
      rememberedPair.eng.startsWith("$review Please check @src/auth.ts\nand run tests."),
      "rememberPromptLocal must preserve newlines AND prepend missing chip to match T3 row.message.text",
    );
    cCtrl.dispose();

    // 4. P1 & P2: k2 reply card mounts inside proseEl.parentElement with footer <P2> tagged data-t3tb-after-prose="true",
    //    AND messagesController handles document.body === null without throwing
    const savedBody = globalThis.document.body;
    globalThis.document.body = null;
    const msgFn = new Function(`"use strict";\n${coreSrc}\n${labelsSrc}\n${messagesSrc}\nreturn { createMessagesController };`);
    const { createMessagesController } = msgFn();
    const nullBodyCtrl = createMessagesController({
      client: { getPromptLocal: () => null, lookupPrompt: async () => ({}), translateReply: async () => ({}) },
      getSettings: () => ({ mode: "bilingual", translateReply: true, driverScope: "claude" }),
      getChatContext: () => ({ overlayActive: true, driver: "claude", working: false }),
      findComposer: () => null,
      openSettings: () => {},
      readRowMessage: () => null,
    });
    nullBodyCtrl.dispose();
    globalThis.document.body = savedBody;

    const k2Row = makeMockEl("div");
    k2Row.setAttribute("data-timeline-row-kind", "message");
    k2Row.setAttribute("data-message-role", "assistant");
    k2Row.setAttribute("data-message-id", "a-k2");
    const k2Inner = makeMockEl("div");
    const proseDiv = makeMockEl("div");
    proseDiv.setAttribute("data-thread-find-text", "true");
    const footerP2 = makeMockEl("div");
    footerP2.setAttribute("data-test-footer", "p2");
    k2Inner.appendChild(proseDiv);
    k2Inner.appendChild(footerP2);
    k2Row.appendChild(k2Inner);

    globalThis.document.querySelector = (sel) => (sel.includes("conversation") ? { querySelectorAll: () => [k2Row] } : null);
    const mCtrl = createMessagesController({
      client: {
        getPromptLocal: () => null,
        lookupPrompt: async () => ({}),
        translateReply: async () => ({ translation: { whole: "已修复该问题。" }, providerId: "vulture", modelId: "deepseek" }),
      },
      getSettings: () => ({ mode: "bilingual", order: "original-first", translateReply: true, driverScope: "claude" }),
      getChatContext: () => ({ overlayActive: true, driver: "claude", working: false }),
      findComposer: () => null,
      openSettings: () => {},
      readRowMessage: () => ({ id: "a-k2", role: "assistant", text: "I have fixed the authentication issue.", streaming: false }),
    });
    mCtrl.sync();
    await waitFor(() => readyCard(k2Inner), "translated card before footer");
    const mountedCard = k2Inner.children.find((c) => c.getAttribute?.("data-t3tb") === "reply-card");
    assert.ok(mountedCard, "Reply card must mount inside k2 inner proseEl.parentElement");
    assert.equal(k2Inner.getAttribute("data-t3tb-order-host"), "original-first");
    assert.equal(footerP2.getAttribute("data-t3tb-after-prose"), "true", "T3 <P2> copy/model footer must stay pinned at bottom (order: 2)");
    mCtrl.dispose();

    // 5. P3: Settings -> General switch toggles off -> on on the SAME button node AND restores "only" mode!
    const generalSection = makeMockEl("div");
    const templateRow = makeMockEl("div");
    templateRow.setAttribute("id", "terminal-close-confirmation");
    const tplH3 = makeMockEl("h3");
    const tplP = makeMockEl("p");
    const tplSwWrap = makeMockEl("div");
    const tplSw = makeMockEl("button");
    tplSw.setAttribute("role", "switch");
    tplSwWrap.appendChild(tplSw);
    templateRow.appendChild(tplH3);
    templateRow.appendChild(tplP);
    templateRow.appendChild(tplSwWrap);
    generalSection.appendChild(templateRow);

    globalThis.document.getElementById = (id) => {
      if (id === "terminal-close-confirmation") return templateRow;
      if (id === "t3tb-settings-entry") return generalSection.children.find((c) => c.id === "t3tb-settings-entry") || null;
      return null;
    };

    let currentSettings = { mode: "only", providerId: "vulture", modelId: "deepseek-v4.1-flash" };
    const sFn = new Function(`"use strict";\n${coreSrc}\n${labelsSrc}\n${settingsSrc}\nreturn { createNativeSettingsUI };`);
    const { createNativeSettingsUI } = sFn();
    const ui = createNativeSettingsUI({
      client: { getCachedCatalog: () => null, getActiveTransport: () => "ipc" },
      getSettings: () => currentSettings,
      updateSettings: (patch) => {
        currentSettings = { ...currentSettings, ...patch };
        ui.syncGeneralEntry();
      },
      subscribeSettings: () => () => {},
    });
    ui.syncGeneralEntry();
    const entryRow = generalSection.children.find((c) => c.id === "t3tb-settings-entry");
    assert.ok(entryRow);
    const swBtn = entryRow.querySelector('[role="switch"]');
    assert.equal(swBtn.getAttribute("aria-checked"), "true");
    // Click 1: only -> off
    swBtn.dispatchEvent({ type: "click", preventDefault: () => {} });
    assert.equal(currentSettings.mode, "off");
    assert.equal(swBtn.getAttribute("aria-checked"), "false");
    // Click 2 on SAME switch node: off -> restores "only" (NOT stuck at off, NOT reset to bilingual!)
    swBtn.dispatchEvent({ type: "click", preventDefault: () => {} });
    assert.equal(currentSettings.mode, "only", "Re-enabling general switch must restore previous 'only' mode");
    assert.equal(swBtn.getAttribute("aria-checked"), "true");
    ui.dispose();
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevEl === undefined) delete globalThis.Element;
    else globalThis.Element = prevEl;
  }
});

test("Pass-8 regressions: LegendList DOM recycling (streaming assistant & untranslated user), 0ms send model sync, Subagent <QN> view & cold-start modelSig coalescing", async () => {
  const [coreSrc, labelsSrc, clientSrc, composerSrc, messagesSrc, entrySrc] = await Promise.all([
    fs.readFile(path.join(rootDir, "core.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/labels.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/client.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/composer.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/messages.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/native-entry.js"), "utf8"),
  ]);

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevEl = globalThis.Element;
  globalThis.Element = Object;

  const makeEl = (tag) => {
    const attrs = new Map();
    const classes = new Set();
    const listeners = new Map();
    const node = {
      tagName: String(tag).toUpperCase(),
      className: "",
      hidden: false,
      isConnected: true,
      children: [],
      parentElement: null,
      _text: "",
      classList: {
        toggle: (cls, force) => {
          if (force === undefined) {
            if (classes.has(cls)) classes.delete(cls);
            else classes.add(cls);
          } else if (force) classes.add(cls);
          else classes.delete(cls);
        },
        remove: (cls) => classes.delete(cls),
        contains: (cls) => classes.has(cls),
      },
      set textContent(v) {
        this._text = String(v);
        this.children = [];
      },
      get textContent() {
        return this.children.length
          ? this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("")
          : this._text;
      },
      appendChild(c) {
        if (c && typeof c === "object") c.parentElement = this;
        this.children.push(c);
        return c;
      },
      remove() {
        if (this.parentElement) {
          this.parentElement.children = this.parentElement.children.filter((x) => x !== this);
          this.parentElement = null;
        }
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      hasAttribute(k) {
        return attrs.has(k);
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      removeEventListener() {},
      contains(t) {
        if (t === this) return true;
        return this.children.some((c) => c && typeof c === "object" && c.contains?.(t));
      },
      closest() {
        return null;
      },
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] || null;
      },
      querySelectorAll(sel) {
        const out = [];
        const parts = sel.split(",").map((s) => s.trim());
        const matchesOne = (n, p) => {
          const clean = p.replace(/^:scope\s*>\s*/, "");
          if (clean === ".t3tb-card-badge") return n.className === "t3tb-card-badge";
          if (clean === ".t3tb-card-body") return n.className === "t3tb-card-body";
          const attrVal = clean.match(/^(?:[a-z0-9]+)?\[([^=\]]+)="([^"]+)"\]$/i);
          if (attrVal) return n.getAttribute?.(attrVal[1]) === attrVal[2];
          return false;
        };
        const directOnly = parts.every((p) => p.startsWith(":scope >"));
        const walk = (cur) => {
          for (const c of cur.children) {
            if (!c || typeof c !== "object") continue;
            if (parts.some((p) => matchesOne(c, p))) out.push(c);
            if (!directOnly) walk(c);
          }
        };
        walk(this);
        return out;
      },
    };
    return node;
  };

  const disposables = [];
  try {
    globalThis.window = {
      __t3tbBridge: { call: async () => ({}) },
      addEventListener: () => {},
      removeEventListener: () => {},
      location: { hash: "", pathname: "/" },
      HTMLTextAreaElement: { prototype: {} },
    };
    globalThis.document = {
      documentElement: { lang: "zh" },
      body: makeEl("body"),
      createElement: (t) => makeEl(t),
      createTextNode: (t) => String(t),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    // 1. P1: LegendList DOM recycling on assistant row (`only` mode -> streaming msgB) AND user row (translated user1 -> untranslated user2)
    const msgFn = new Function(`"use strict";\n${coreSrc}\n${labelsSrc}\n${messagesSrc}\nreturn { createMessagesController };`);
    const { createMessagesController } = msgFn();

    const recycledAssistantRow = makeEl("div");
    recycledAssistantRow.setAttribute("data-timeline-row-kind", "message");
    recycledAssistantRow.setAttribute("data-message-role", "assistant");
    recycledAssistantRow.setAttribute("data-message-id", "msgA");
    const k2Wrap = makeEl("div");
    const prose = makeEl("div");
    prose.setAttribute("data-thread-find-text", "true");
    k2Wrap.appendChild(prose);
    recycledAssistantRow.appendChild(k2Wrap);

    const recycledUserRow = makeEl("div");
    recycledUserRow.setAttribute("data-timeline-row-kind", "message");
    recycledUserRow.setAttribute("data-message-role", "user");
    recycledUserRow.setAttribute("data-message-id", "u1");

    let liveAssistantMsg = { id: "msgA", role: "assistant", text: "First completed English message.", streaming: false };
    let liveUserMsg = { id: "u1", role: "user", text: "Please fix login timeout", streaming: false };

    globalThis.document.querySelector = (sel) =>
      sel.includes("conversation") ? { querySelectorAll: () => [recycledUserRow, recycledAssistantRow] } : null;

    let pendingUser2Resolve = null;
    const mCtrl = createMessagesController({
      client: {
        getCachedCatalog: () => null,
        getPromptLocal: (txt) => (txt === "Please fix login timeout" ? { original: "请修复登录超时", english: txt } : null),
        lookupPrompt: (txt) =>
          txt === "Run npm test"
            ? new Promise((r) => {
                pendingUser2Resolve = r;
              })
            : Promise.resolve({}),
        translateReply: async () => ({ translation: { whole: "第一条已完成译文。" }, providerId: "vulture", modelId: "deepseek" }),
      },
      getSettings: () => ({ mode: "only", order: "original-first", translateReply: true, driverScope: "claude" }),
      getChatContext: () => ({ overlayActive: true, driver: "claude", working: false }),
      findComposer: () => null,
      openSettings: () => {},
      readRowMessage: (el) => (el === recycledAssistantRow ? liveAssistantMsg : liveUserMsg),
    });

    disposables.push(mCtrl);

    // Wait for both post-RPC DOM updates before recycling the rows.
    mCtrl.sync();
    await waitFor(() => readyCard(k2Wrap) && recycledUserRow.querySelector('[data-t3tb="user-note"]'), "initial card and note");
    // Verify msgA is hidden in `only` mode with translation card mounted, and u1 has "原中文：请修复登录超时"
    assert.equal(prose.classList.contains("t3tb-hidden-original"), true);
    assert.ok(k2Wrap.querySelector('[data-t3tb="reply-card"]'));
    assert.ok(recycledUserRow.querySelector('[data-t3tb="user-note"]'));

    // Now simulate LegendList recycling BOTH DOM nodes in-place for streaming msgB and untranslated u2!
    recycledAssistantRow.setAttribute("data-message-id", "msgB");
    liveAssistantMsg = { id: "msgB", role: "assistant", text: "Streaming new reply...", streaming: true };
    recycledUserRow.setAttribute("data-message-id", "u2");
    liveUserMsg = { id: "u2", role: "user", text: "Run npm test", streaming: false };

    mCtrl.sync();
    await waitFor(() => pendingUser2Resolve, "recycled user lookup");
    assert.equal(
      prose.classList.contains("t3tb-hidden-original"),
      false,
      "Recycled streaming assistant row MUST unhide proseEl immediately in 'only' mode",
    );
    assert.equal(
      k2Wrap.querySelector('[data-t3tb="reply-card"]'),
      null,
      "Recycled streaming assistant row MUST strip previous message's stale translation card",
    );
    assert.equal(
      recycledUserRow.querySelector('[data-t3tb="user-note"]'),
      null,
      "Recycled user row MUST strip previous message's Chinese footnote even while lookupPrompt is pending",
    );
    pendingUser2Resolve?.({ original: null, english: null });
    mCtrl.dispose();

    // 2. P2: Subagent read-only view (`[data-chat-composer-stack="true"]` + `<QN>` Fiber without <form>)
    const subStack = makeEl("div");
    subStack.setAttribute("data-chat-composer-stack", "true");
    const qnFiber = {
      tag: 0,
      memoizedProps: {
        provider: { driverKind: "claudeAgent", instanceId: "sub-claude-1" },
        modelLabel: "Custom Subagent Alias",
        status: "running",
        onOpenParent: () => {},
      },
      child: null,
      sibling: null,
    };
    subStack.__reactFiber$sub = { tag: 5, memoizedProps: {}, child: qnFiber, sibling: null };
    globalThis.document.querySelectorAll = (sel) => (sel === '[data-chat-composer-stack="true"]' ? [subStack] : []);

    const extractEntry = new Function(
      `"use strict";\n${coreSrc}\n${labelsSrc}\n` +
        entrySrc.replace(
          "function startNativeTranslateBridge(injectedCssText) {",
          "function startNativeTranslateBridge(injectedCssText) {\n  if (injectedCssText === '__EXTRACT_P8__') return { findMainComposer, readFiberChatContext };",
        ) +
        `\nreturn startNativeTranslateBridge('__EXTRACT_P8__');`,
    );
    const entryHelpers = extractEntry();
    assert.equal(entryHelpers.findMainComposer(), subStack, "Subagent view must pick pointer-events-auto stack over outer overlay");
    const subCtx = entryHelpers.readFiberChatContext(subStack);
    assert.equal(subCtx.driver, "claude", "Subagent <QN> provider.driverKind must resolve to 'claude'");
    assert.equal(subCtx.working, true, "Subagent status='running' must report working=true");
    globalThis.document.querySelectorAll = () => [];

    // 3. P2: 0ms fresh context read on send (`getChatContext(true)`) after instant model switch
    let liveDriver = "codex";
    let freshRequested = false;
    let kdHandler = null;
    const fakeTa = { tagName: "TEXTAREA", value: "请修复这里的并发问题", focus: () => {}, dispatchEvent: () => {} };
    const fakeForm = makeEl("form");
    fakeForm.matches = (s) => s.includes("form");
    fakeForm.querySelector = (sel) => (sel.includes("textarea") ? fakeTa : null);
    fakeForm.querySelectorAll = () => [];
    fakeForm.addEventListener = (ev, fn) => {
      if (ev === "keydown") kdHandler = fn;
    };
    const compFn = new Function(`"use strict";\n${coreSrc}\n${labelsSrc}\n${composerSrc}\nreturn { createComposerController };`);
    const { createComposerController } = compFn();
    let promptTranslated = 0;
    const cCtrl = createComposerController({
      client: {
        getCachedCatalog: () => null,
        rememberPromptLocal: () => {},
        translatePrompt: async () => {
          promptTranslated += 1;
          return { translated: "Please fix the concurrency issue here." };
        },
      },
      getSettings: () => ({ mode: "bilingual", translatePrompt: true, driverScope: "claude", showComposerBar: false }),
      updateSettings: () => {},
      // Cached context is still stale "codex", while fresh=true returns live "claude"!
      getChatContext: (fresh = false) => {
        if (fresh) {
          freshRequested = true;
          return { overlayActive: true, driver: liveDriver };
        }
        return { overlayActive: true, driver: "codex" };
      },
      findComposer: () => fakeForm,
      openSettings: () => {},
    });
    disposables.push(cCtrl);
    cCtrl.sync();
    liveDriver = "claude";
    let enterIntercepted = false;
    kdHandler({
      key: "Enter",
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      repeat: false,
      isComposing: false,
      keyCode: 13,
      preventDefault: () => {
        enterIntercepted = true;
      },
      stopImmediatePropagation: () => {},
    });
    assert.equal(freshRequested, true, "shouldInterceptNow must request fresh=true context");
    assert.equal(enterIntercepted, true, "0ms fresh driver read must intercept immediately after shortcut switch to Claude");
    await waitFor(() => fakeTa.value === "Please fix the concurrency issue here.", "fresh driver translation");
    assert.equal(promptTranslated, 1);
    cCtrl.dispose();

    // 4. P3: Cold-start auto-model warmup coalescing (providerId "" -> hydrated "vulture/deepseek-v4.1-flash" mid-flight = 1 RPC call!)
    let rpcReplyCalls = 0;
    let finishFirstRpc = null;
    let coldSettings = { mode: "bilingual", order: "original-first", translateReply: true, driverScope: "claude", providerId: "", modelId: "", ompAgentDir: "", targetLang: "Simplified Chinese" };
    globalThis.window.__t3tbBridge = {
      call: (method) => {
        if (method === "translateReply") {
          rpcReplyCalls += 1;
          return new Promise((r) => {
            finishFirstRpc = () =>
              r({
                ok: true,
                translation: { whole: "冷启动单次合并译文。" },
                providerId: "vulture",
                modelId: "deepseek-v4.1-flash",
              });
          });
        }
        return Promise.resolve({});
      },
    };
    const clientFn = new Function(`"use strict";\n${coreSrc}\n${labelsSrc}\n${clientSrc}\nreturn { createBridgeClient };`);
    const { createBridgeClient } = clientFn();
    const bClient = createBridgeClient({ getSettings: () => coldSettings });

    const coldRow = makeEl("div");
    coldRow.setAttribute("data-timeline-row-kind", "message");
    coldRow.setAttribute("data-message-role", "assistant");
    coldRow.setAttribute("data-message-id", "cold-1");
    const coldProse = makeEl("div");
    coldProse.setAttribute("data-thread-find-text", "true");
    coldRow.appendChild(coldProse);
    globalThis.document.querySelector = (sel) =>
      sel.includes("conversation") ? { querySelectorAll: () => [coldRow] } : null;

    let coldScans = 0;
    const coldCtrl = createMessagesController({
      client: bClient,
      getSettings: () => coldSettings,
      getChatContext: () => ({ overlayActive: true, driver: "claude", working: false }),
      findComposer: () => null,
      openSettings: () => {},
      readRowMessage: () => {
        coldScans += 1;
        return { id: "cold-1", role: "assistant", text: "Cold start visible English message.", streaming: false };
      },
    });
    disposables.push(coldCtrl);
    coldCtrl.sync();
    await waitFor(() => finishFirstRpc, "cold-start RPC");
    assert.equal(rpcReplyCalls, 1, "Initial cold-start scan fires 1st translateReply");

    // Mid-flight: OMP catalog warmup finishes and writes defaultSelection into settings!
    const beforeHydration = coldScans;
    coldSettings = { ...coldSettings, providerId: "vulture", modelId: "deepseek-v4.1-flash" };
    coldCtrl.sync();
    await waitFor(() => coldScans > beforeHydration, "scan with hydrated model");
    assert.equal(rpcReplyCalls, 1, "Hydrating default model mid-flight must coalesce without firing a 2nd IPC");

    finishFirstRpc?.();
    await waitFor(() => readyCard(coldRow), "coalesced translation");
    assert.equal(rpcReplyCalls, 1, "After completion, hydrated signature matches without re-requesting");
    assert.ok(coldRow.querySelector('[data-t3tb="reply-card"]'), "Coalesced reply card renders cleanly");
    coldCtrl.dispose();
  } finally {
    for (const d of disposables) {
      try {
        d.dispose();
      } catch {
        // Ignore already-disposed controllers
      }
    }
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevEl === undefined) delete globalThis.Element;
    else globalThis.Element = prevEl;
  }
});

test("Self-managed Provider & Model Manager UI: add, edit (keep blank key), two-click delete, and optional OMP import", async () => {
  const [coreSrc, labelsSrc, settingsSrc] = await Promise.all([
    fs.readFile(path.join(rootDir, "core.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/labels.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/native-settings.js"), "utf8"),
  ]);

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevEl = globalThis.Element;
  globalThis.Element = Object;

  const makeEl = (tag) => {
    const attrs = new Map();
    const listeners = new Map();
    const node = {
      tagName: String(tag).toUpperCase(),
      className: "",
      children: [],
      parentElement: null,
      _text: "",
      _value: "",
      set value(v) {
        this._value = String(v ?? "");
      },
      get value() {
        return this._value;
      },
      set textContent(v) {
        this._text = String(v);
        this.children = [];
      },
      get textContent() {
        return this.children.length
          ? this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("")
          : this._text;
      },
      appendChild(c) {
        if (c && typeof c === "object") c.parentElement = this;
        this.children.push(c);
        return c;
      },
      remove() {
        if (this.parentElement) {
          this.parentElement.children = this.parentElement.children.filter((x) => x !== this);
          this.parentElement = null;
        }
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      removeEventListener(ev, fn) {
        const arr = listeners.get(ev);
        if (arr) listeners.set(ev, arr.filter((x) => x !== fn));
      },
      dispatchEvent(ev) {
        for (const fn of listeners.get(ev.type) || []) fn(ev);
      },
      click() {
        this.dispatchEvent({ type: "click", target: this, stopPropagation() {}, preventDefault() {} });
      },
      contains(target) {
        if (target === this) return true;
        return this.children.some((c) => c && typeof c === "object" && c.contains?.(target));
      },
      querySelector(sel) {
        const m = sel.match(/^\[([a-z0-9-]+)="([^"]+)"\]$/i);
        const walk = (cur) => {
          for (const c of cur.children) {
            if (c && typeof c === "object") {
              if (m && c.getAttribute?.(m[1]) === m[2]) return c;
              const hit = walk(c);
              if (hit) return hit;
            }
          }
          return null;
        };
        return walk(this);
      },
      focus() {
        if (globalThis.document) globalThis.document.activeElement = this;
      },
    };
    return node;
  };

  try {
    const bodyEl = makeEl("body");
    globalThis.document = {
      documentElement: { lang: "zh" },
      body: bodyEl,
      activeElement: null,
      getElementById: () => null,
      createElement: (t) => makeEl(t),
      createTextNode: (t) => String(t),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    globalThis.window = {
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    let providers = [];
    let settings = {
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
      bridgeUrl: "http://127.0.0.1:18923",
      disableThinking: true,
      skipThoughtBubbles: true,
      showComposerBar: true,
      extraBodyJson: "",
    };
    const subs = new Set();
    const upsertCalls = [];
    const deleteCalls = [];
    let importCalls = 0;

    const makeSnap = () => ({
      ok: true,
      configPath: "/mock/providers.json",
      source: "plugin-config",
      providers: providers.map((p) => ({ ...p })),
      defaultSelection: providers[0]
        ? { providerId: providers[0].id, modelId: providers[0].models[0]?.id || "", reason: "plugin:default" }
        : { providerId: "", modelId: "", reason: "none" },
      warnings: [],
    });

    const modalFn = new Function(`"use strict";\n${coreSrc}\n${labelsSrc}\n${settingsSrc}\nreturn { createNativeSettingsUI };`);
    const { createNativeSettingsUI } = modalFn();
    const ui = createNativeSettingsUI({
      client: {
        getCachedCatalog: () => makeSnap(),
        getActiveTransport: () => "ipc",
        getProviders: async () => makeSnap(),
        upsertProvider: async (input) => {
          upsertCalls.push(input);
          const idx = providers.findIndex((p) => p.id === (input.originalId || input.id));
          const record = {
            id: input.id,
            baseUrl: input.baseUrl,
            api: input.api,
            auth: input.auth,
            hasApiKey: input.auth === "none" || Boolean(input.apiKey) || Boolean(idx >= 0 && providers[idx].hasApiKey),
            apiKeyMasked: input.apiKey ? "sk-••••" + input.apiKey.slice(-4) : (idx >= 0 ? providers[idx].apiKeyMasked : ""),
            models: input.models,
          };
          if (idx >= 0) providers[idx] = record;
          else providers.push(record);
          return { ...makeSnap(), provider: record };
        },
        deleteProvider: async (id) => {
          deleteCalls.push(id);
          providers = providers.filter((p) => p.id !== id);
          return makeSnap();
        },
        importFromOmp: async () => {
          importCalls += 1;
          providers.push({
            id: "vulture",
            baseUrl: "https://vulture.example/v1",
            api: "openai-completions",
            auth: "apiKey",
            hasApiKey: true,
            apiKeyMasked: "sk-••••omp1",
            models: [{ id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" }],
          });
          return { ...makeSnap(), importedCount: 1, ompAgentDir: "~/.omp/agent" };
        },
        getCacheStats: async () => ({ replyEntries: 0, promptEntries: 0 }),
      },
      getSettings: () => settings,
      updateSettings: (patch) => {
        settings = { ...settings, ...patch };
        for (const fn of subs) fn();
      },
      subscribeSettings: (fn) => {
        subs.add(fn);
        return () => subs.delete(fn);
      },
    });

    ui.open();
    const modalBody = bodyEl.children[0].children[0].children[1];
    const initialSection = modalBody.children[0];
    await waitFor(() => modalBody.children[0] !== initialSection, "provider refresh");

    // 1. Click "+ Add" -> fill DeepSeek fields -> Save
    modalBody.querySelector('[data-t3tb-action="add-provider"]').click();
    const idInput = modalBody.querySelector('[data-t3tb-field="edit-id"]');
    const urlInput = modalBody.querySelector('[data-t3tb-field="edit-baseUrl"]');
    const keyInput = modalBody.querySelector('[data-t3tb-field="edit-apiKey"]');
    const modelsInput = modalBody.querySelector('[data-t3tb-field="edit-models"]');
    idInput.value = "custom-ds";
    idInput.dispatchEvent({ type: "input", target: idInput });
    urlInput.value = "https://api.deepseek.com/v1";
    urlInput.dispatchEvent({ type: "input", target: urlInput });
    keyInput.value = "sk-user-key-5566";
    keyInput.dispatchEvent({ type: "input", target: keyInput });
    modelsInput.value = "deepseek-chat | DeepSeek Chat\ndeepseek-reasoner";
    modelsInput.dispatchEvent({ type: "input", target: modelsInput });

    modalBody.querySelector('[data-t3tb-action="save-provider"]').click();
    await waitFor(() => modalBody.querySelector('[data-t3tb-action="edit-provider"]'), "added provider");
    assert.equal(upsertCalls.length, 1);
    assert.equal(upsertCalls[0].id, "custom-ds");
    assert.equal(upsertCalls[0].models.length, 2);
    assert.equal(settings.providerId, "custom-ds");
    assert.equal(settings.modelId, "deepseek-chat");

    // 2. Click "Edit" -> save with blank API key -> preserves key
    modalBody.querySelector('[data-t3tb-action="edit-provider"]').click();
    modalBody.querySelector('[data-t3tb-action="save-provider"]').click();
    await waitForEditorClosed(modalBody);
    assert.equal(upsertCalls.length, 2);
    assert.equal(upsertCalls[1].apiKey, "");
    assert.equal(providers[0].hasApiKey, true);

    // 3. Two-click delete requires confirmation click
    modalBody.querySelector('[data-t3tb-action="delete-provider"]').click();
    assert.equal(deleteCalls.length, 0, "First delete click must only enter confirmation state");
    modalBody.querySelector('[data-t3tb-action="delete-provider"]').click();
    await waitFor(() => !modalBody.querySelector('[data-t3tb-action="delete-provider"]'), "deleted provider");
    assert.deepEqual(deleteCalls, ["custom-ds"]);
    assert.equal(providers.length, 0);

    // 4. Optional one-click OMP import works on demand
    modalBody.querySelector('[data-t3tb-action="import-omp"]').click();
    await waitFor(() => modalBody.querySelector('[data-t3tb-action="edit-provider"]'), "imported provider");
    assert.equal(importCalls, 1);
    assert.equal(providers.length, 1);
    assert.equal(providers[0].id, "vulture");

    ui.dispose();
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevEl === undefined) delete globalThis.Element;
    else globalThis.Element = prevEl;
  }
});

test("Hardening regressions: multi-cycle reply scan stability, cross-thread prompt isolation, Escape cancel, hidden send filter, literalText guard, mixed thinking preserve, clearApiKey & DOM clobber guard", async (t) => {
  const [coreSrc, labelsSrc, clientSrc, composerSrc, messagesSrc, settingsSrc, entrySrc] = await Promise.all([
    fs.readFile(path.join(rootDir, "core.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/labels.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/client.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/composer.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/messages.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/native-settings.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/native-entry.js"), "utf8"),
  ]);

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevEl = globalThis.Element;
  globalThis.Element = Object;

  const makeEl = (tag) => {
    const attrs = new Map();
    const classes = new Set();
    const listeners = new Map();
    const node = {
      tagName: String(tag).toUpperCase(),
      className: "",
      hidden: false,
      disabled: false,
      isConnected: true,
      children: [],
      parentElement: null,
      _text: "",
      _value: "",
      classList: {
        toggle: (cls, force) => {
          if (force === undefined) {
            if (classes.has(cls)) classes.delete(cls);
            else classes.add(cls);
          } else if (force) classes.add(cls);
          else classes.delete(cls);
        },
        remove: (cls) => classes.delete(cls),
        contains: (cls) => classes.has(cls),
      },
      set value(v) {
        this._value = String(v ?? "");
      },
      get value() {
        return this._value;
      },
      set textContent(v) {
        this._text = String(v);
        this.children = [];
      },
      get textContent() {
        return this.children.length
          ? this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("")
          : this._text;
      },
      appendChild(c) {
        if (c && typeof c === "object") c.parentElement = this;
        this.children.push(c);
        return c;
      },
      remove() {
        if (this.parentElement) {
          this.parentElement.children = this.parentElement.children.filter((x) => x !== this);
          this.parentElement = null;
        }
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      hasAttribute(k) {
        return attrs.has(k);
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      removeEventListener(ev, fn) {
        const arr = listeners.get(ev);
        if (arr) listeners.set(ev, arr.filter((x) => x !== fn));
      },
      dispatchEvent(ev) {
        for (const fn of listeners.get(ev.type) || []) fn(ev);
      },
      click() {
        this.dispatchEvent({ type: "click", target: this, stopPropagation() {}, preventDefault() {} });
      },
      focus() {
        if (globalThis.document) globalThis.document.activeElement = this;
      },
      contains(t) {
        if (t === this) return true;
        return this.children.some((c) => c && typeof c === "object" && c.contains?.(t));
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          const parts = String(sel || "").split(",").map((s) => s.trim());
          for (const p of parts) {
            if (p === "[hidden]" && (cur.hidden || cur.hasAttribute?.("hidden"))) return cur;
            if (p === "[inert]" && cur.hasAttribute?.("inert")) return cur;
            const attrVal = p.match(/^\[([^=\]]+)="([^"]+)"\]$/);
            if (attrVal && cur.getAttribute?.(attrVal[1]) === attrVal[2]) return cur;
            const attrOnly = p.match(/^\[([^=\]]+)\]$/);
            if (attrOnly && cur.hasAttribute?.(attrOnly[1])) return cur;
          }
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] || null;
      },
      querySelectorAll(sel) {
        const out = [];
        const parts = sel.split(",").map((s) => s.trim());
        const matchesOne = (n, p) => {
          const clean = p.replace(/^:scope\s*>\s*/, "");
          if (clean === ".t3tb-card-badge") return n.className === "t3tb-card-badge";
          if (clean === ".t3tb-card-body") return n.className === "t3tb-card-body";
          if (clean === "button") return n.tagName === "BUTTON";
          if (clean === "textarea") return n.tagName === "TEXTAREA";
          if (clean === "input") return n.tagName === "INPUT";
          if (clean === "select") return n.tagName === "SELECT";
          if (clean === "form") return n.tagName === "FORM";
          const attrVal = clean.match(/^(?:[a-z0-9]+)?\[([^=\]]+)="([^"]+)"\]$/i);
          if (attrVal) {
            const tagPrefix = clean.match(/^([a-z0-9]+)\[/i)?.[1];
            if (tagPrefix && n.tagName !== tagPrefix.toUpperCase()) return false;
            return n.getAttribute?.(attrVal[1]) === attrVal[2];
          }
          return false;
        };
        const directOnly = parts.every((p) => p.startsWith(":scope >"));
        const walk = (cur) => {
          for (const c of cur.children) {
            if (!c || typeof c !== "object") continue;
            if (parts.some((p) => matchesOne(c, p))) out.push(c);
            if (!directOnly) walk(c);
          }
        };
        walk(this);
        return out;
      },
    };
    return node;
  };

  const disposables = [];
  try {
    // 0. Core Unicode path stripping
    const coreFn = new Function(`"use strict";\n${coreSrc}\nreturn { isMostlyEnglish };`);
    const { isMostlyEnglish } = coreFn();
    assert.equal(
      isMostlyEnglish("Please inspect @docs/架构设计.md and summarize the changes cleanly"),
      true,
      "Unicode @mention path must be stripped before language detection",
    );

    // 1. Multi-cycle reply scan stability (NO infinite 180ms loop!)
    let ipcReplyCalls = 0;
    let clientTranslateCalls = 0;
    let styleMounted = false;
    globalThis.document = {
      documentElement: { lang: "zh", appendChild: () => { styleMounted = true; } },
      head: { appendChild: () => { styleMounted = true; } },
      body: makeEl("body"),
      activeElement: null,
      getElementById: () => null,
      createElement: (t) => makeEl(t),
      createTextNode: (t) => String(t),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    globalThis.window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      location: { hash: "", pathname: "/" },
      HTMLTextAreaElement: { prototype: {} },
    };

    // Named-element clobber guard (window.desktopBridge = DOM node without __t3tbBridge)
    globalThis.window.desktopBridge = { nodeType: 1, getWsUrl: () => "ws://fake" };
    const entryGuardFn = new Function(`"use strict";\n${coreSrc}\n${labelsSrc}\n${entrySrc}\nstartNativeTranslateBridge(".x{}");`);
    entryGuardFn();
    assert.equal(styleMounted, false, "DOM node clobbering window.desktopBridge must NOT inject bridge");
    delete globalThis.window.desktopBridge;

    globalThis.window.__t3tbBridge = {
      call: async (method) => {
        if (method === "translateReply") {
          ipcReplyCalls += 1;
          return {
            ok: true,
            translation: { whole: "稳定单次译文。" },
            providerId: "vulture",
            modelId: "deepseek-v4.1-flash",
          };
        }
        return {};
      },
    };
    const stableSettings = {
      mode: "bilingual",
      order: "original-first",
      targetLang: "Simplified Chinese",
      translateReply: true,
      driverScope: "claude",
      providerId: "vulture",
      modelId: "deepseek-v4.1-flash",
      ompAgentDir: "",
    };
    const clientMod = new Function(`"use strict";\n${coreSrc}\n${labelsSrc}\n${clientSrc}\nreturn { createBridgeClient };`)();
    const rawClient = clientMod.createBridgeClient({ getSettings: () => stableSettings });
    const wrappedClient = {
      ...rawClient,
      translateReply: (...args) => {
        clientTranslateCalls += 1;
        return rawClient.translateReply(...args);
      },
    };
    const msgRow = makeEl("div");
    msgRow.setAttribute("data-timeline-row-kind", "message");
    msgRow.setAttribute("data-message-role", "assistant");
    msgRow.setAttribute("data-message-id", "stable-1");
    const prose = makeEl("div");
    prose.setAttribute("data-thread-find-text", "true");
    msgRow.appendChild(prose);
    globalThis.document.querySelector = (sel) => (sel.includes("conversation") ? { querySelectorAll: () => [msgRow] } : null);

    const { createMessagesController } = new Function(`"use strict";\n${coreSrc}\n${labelsSrc}\n${messagesSrc}\nreturn { createMessagesController };`)();
    let stableScans = 0;
    const mCtrl = createMessagesController({
      client: wrappedClient,
      getSettings: () => stableSettings,
      getChatContext: () => ({ overlayActive: true, driver: "claude", working: false }),
      findComposer: () => null,
      openSettings: () => {},
      readRowMessage: () => {
        stableScans += 1;
        return { id: "stable-1", role: "assistant", text: "Stable finalized reply sentence.", streaming: false };
      },
    });
    disposables.push(mCtrl);
    mCtrl.sync();
    // Observe actual completed scans, including two after the translation is ready.
    await waitFor(() => readyCard(msgRow), "stable reply rendered");
    let previousScan = stableScans;
    mCtrl.sync();
    await waitFor(() => stableScans > previousScan, "first rescan");
    previousScan = stableScans;
    mCtrl.sync();
    await waitFor(() => stableScans > previousScan, "second rescan");
    assert.equal(clientTranslateCalls, 1, "Messages controller must NOT re-translate on subsequent scan cycles");
    assert.equal(ipcReplyCalls, 1, "Raw IPC translateReply must fire exactly once");
    mCtrl.dispose();

    // 2. Composer: cross-thread prompt isolation, Escape cancel, hidden send filter & literalText guard
    const { createComposerController } = new Function(`"use strict";\n${coreSrc}\n${labelsSrc}\n${composerSrc}\nreturn { createComposerController };`)();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let currentThreadKey = "env:thread-A";
    let kdHandler = null;
    let sendClicksHidden = 0;
    let sendClicksVisible = 0;
    const hiddenWrap = makeEl("div");
    hiddenWrap.setAttribute("inert", "");
    const hiddenBtn = makeEl("button");
    hiddenBtn.setAttribute("type", "submit");
    hiddenBtn.click = () => { sendClicksHidden += 1; };
    hiddenWrap.appendChild(hiddenBtn);

    const visibleBtn = makeEl("button");
    visibleBtn.setAttribute("type", "submit");
    visibleBtn.click = () => { sendClicksVisible += 1; };

    const ta = makeEl("textarea");
    ta.tagName = "TEXTAREA";
    ta.value = "请帮我重构登录流程";
    ta.dispatchEvent = () => {};
    const form = makeEl("form");
    form.matches = (s) => s.includes("form");
    form.appendChild(hiddenWrap);
    form.appendChild(visibleBtn);
    form.appendChild(ta);
    const origAdd = form.addEventListener.bind(form);
    form.addEventListener = (ev, fn) => {
      if (ev === "keydown") kdHandler = fn;
      origAdd(ev, fn);
    };

    const resolvers = [];
    const cCtrl = createComposerController({
      client: {
        getCachedCatalog: () => null,
        rememberPromptLocal: () => {},
        translatePrompt: () => new Promise((r) => resolvers.push(r)),
      },
      getSettings: () => ({ mode: "bilingual", translatePrompt: true, driverScope: "claude", showComposerBar: false }),
      updateSettings: () => {},
      getChatContext: () => ({ overlayActive: true, driver: "claude", threadKey: currentThreadKey }),
      findComposer: () => form,
      openSettings: () => {},
    });
    disposables.push(cCtrl);
    cCtrl.sync();
    cCtrl.onThreadChange("env:thread-A");

    // 2a. Start prompt in thread-A -> switch to thread-B -> resolve thread-A RPC
    kdHandler({ key: "Enter", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, repeat: false, isComposing: false, keyCode: 13, preventDefault() {}, stopImmediatePropagation() {} });
    assert.equal(resolvers.length, 1);
    currentThreadKey = "env:thread-B";
    cCtrl.onThreadChange("env:thread-B");
    ta.value = "thread-B draft";
    resolvers[0]({ translated: "Please refactor the login flow." });
    await settleComposer(t);
    assert.equal(ta.value, "thread-B draft", "Stale thread-A translation must NEVER overwrite thread-B editor");
    assert.equal(sendClicksHidden, 0);
    assert.equal(sendClicksVisible, 0, "Stale thread-A translation must NEVER send into thread-B");

    // 2b. Escape cancels in-flight translation
    ta.value = "需要取消的翻译";
    kdHandler({ key: "Enter", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, repeat: false, isComposing: false, keyCode: 13, preventDefault() {}, stopImmediatePropagation() {} });
    assert.equal(resolvers.length, 2);
    let escPrevented = false;
    kdHandler({ key: "Escape", isComposing: false, preventDefault() { escPrevented = true; }, stopImmediatePropagation() {} });
    assert.equal(escPrevented, true);
    resolvers[1]({ translated: "Should be discarded." });
    await settleComposer(t);
    assert.equal(ta.value, "需要取消的翻译");
    assert.equal(sendClicksVisible, 0);

    // 2c. Visible send button selected over inert hidden button
    ta.value = "正常发送测试";
    kdHandler({ key: "Enter", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, repeat: false, isComposing: false, keyCode: 13, preventDefault() {}, stopImmediatePropagation() {} });
    assert.equal(resolvers.length, 3);
    resolvers[2]({ translated: "Normal send test." });
    await settleComposer(t);
    assert.equal(sendClicksHidden, 0, "Inert hidden submit button must be skipped");
    assert.equal(sendClicksVisible, 1, "Visible submit button must be clicked");

    // 2d. literalText Fiber skips prompt translation
    ta.value = "请原样保留我的字面回答";
    ta.__reactFiber$lit = { memoizedProps: { literalText: true }, return: null };
    let litPrevented = false;
    kdHandler({ key: "Enter", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, repeat: false, isComposing: false, keyCode: 13, preventDefault() { litPrevented = true; }, stopImmediatePropagation() {} });
    assert.equal(litPrevented, false, "literalText pending answer must bypass translation");
    assert.equal(resolvers.length, 3);
    cCtrl.dispose();

    t.mock.timers.reset();

    // 3. Settings UI: mixed thinkingMode preserve, explicit "none" round-trip, and clearApiKey toggle
    const bodyEl = makeEl("body");
    globalThis.document.body = bodyEl;
    let providers = [
      {
        id: "mixed-prov",
        baseUrl: "https://api.example.com/v1",
        api: "openai-completions",
        auth: "apiKey",
        hasApiKey: true,
        apiKeyMasked: "sk-••••9999",
        models: [
          { id: "model-effort", name: "Effort Model", reasoning: true, thinkingMode: "effort", thinkingEfforts: ["low", "high"] },
          { id: "model-plain", name: "Plain Model", reasoning: false, thinkingMode: null, thinkingEfforts: null },
        ],
      },
    ];
    let sSettings = {
      mode: "bilingual",
      order: "original-first",
      targetLang: "Simplified Chinese",
      translatePrompt: true,
      translateReply: true,
      driverScope: "claude",
      enabledDrivers: ["claude"],
      providerId: "mixed-prov",
      modelId: "model-effort",
      fallbackProviderId: "",
      fallbackModelId: "",
      ompAgentDir: "",
      transportMode: "auto",
      bridgeUrl: "http://127.0.0.1:18923",
      disableThinking: true,
      skipThoughtBubbles: true,
      showComposerBar: true,
      extraBodyJson: "",
    };
    const upserts = [];
    const snap = () => ({
      ok: true,
      configPath: "/mock/providers.json",
      source: "plugin-config",
      providers: providers.map((p) => ({ ...p })),
      defaultSelection: { providerId: "mixed-prov", modelId: "model-effort" },
      warnings: [],
    });
    const { createNativeSettingsUI } = new Function(`"use strict";\n${coreSrc}\n${labelsSrc}\n${settingsSrc}\nreturn { createNativeSettingsUI };`)();
    const ui = createNativeSettingsUI({
      client: {
        getCachedCatalog: () => snap(),
        getActiveTransport: () => "ipc",
        getProviders: async () => snap(),
        upsertProvider: async (input) => {
          upserts.push(input);
          providers = [
            {
              ...providers[0],
              hasApiKey: input.clearApiKey ? false : providers[0].hasApiKey,
              apiKeyMasked: input.clearApiKey ? "" : providers[0].apiKeyMasked,
              models: input.models,
            },
          ];
          return { ...snap(), provider: providers[0] };
        },
        getCacheStats: async () => ({ replyEntries: 0, promptEntries: 0 }),
      },
      getSettings: () => sSettings,
      updateSettings: (p) => { sSettings = { ...sSettings, ...p }; },
      subscribeSettings: () => () => {},
    });
    disposables.push(ui);
    ui.open();
    const modalBody = bodyEl.children[0].children[0].children[1];
    const initialSection = modalBody.children[0];
    await waitFor(() => modalBody.children[0] !== initialSection, "provider refresh");

    // 3a. Edit mixed provider & save without changing thinking select -> preserves both models' modes
    modalBody.querySelector('[data-t3tb-action="edit-provider"]').click();
    assert.equal(modalBody.querySelector('[data-t3tb-field="edit-thinking"]').value, "preserve");
    modalBody.querySelector('[data-t3tb-action="save-provider"]').click();
    await waitForEditorClosed(modalBody);
    assert.equal(upserts[0].models[0].thinkingMode, "effort");
    assert.equal(upserts[0].models[1].thinkingMode, null);
    assert.equal(upserts[0].models[1].reasoning, false);

    // 3b. Re-open edit -> choose "none" + toggle clearApiKey -> save sends clearApiKey:true and thinkingMode:"none"
    modalBody.querySelector('[data-t3tb-action="edit-provider"]').click();
    const thinkSel = modalBody.querySelector('[data-t3tb-field="edit-thinking"]');
    thinkSel.value = "none";
    thinkSel.dispatchEvent({ type: "change", target: thinkSel });
    modalBody.querySelector('[data-t3tb-action="toggle-clear-key"]').click();
    modalBody.querySelector('[data-t3tb-action="save-provider"]').click();
    await waitForEditorClosed(modalBody);
    assert.equal(upserts[1].clearApiKey, true);
    assert.equal(upserts[1].models[0].thinkingMode, "none");
    assert.equal(upserts[1].models[1].thinkingMode, "none");

    // 3c. Re-open edit -> thinkingMode round-trips as "none"
    modalBody.querySelector('[data-t3tb-action="edit-provider"]').click();
    assert.equal(modalBody.querySelector('[data-t3tb-field="edit-thinking"]').value, "none");
    ui.dispose();
  } finally {
    for (const d of disposables) {
      try {
        d.dispose();
      } catch {
        // Ignore already disposed
      }
    }
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevEl === undefined) delete globalThis.Element;
    else globalThis.Element = prevEl;
  }
});

test("Cross-thread translation isolation: per-thread state, detached send to origin A without touching B, editor snapshot & waitTwoFrames guards, user-edit cancel, and Fiber/history hooks", async (t) => {
  const [coreSrc, labelsSrc, composerSrc, entrySrc] = await Promise.all([
    fs.readFile(path.join(rootDir, "core.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/labels.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/composer.js"), "utf8"),
    fs.readFile(path.join(rootDir, "web/native-entry.js"), "utf8"),
  ]);

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevEl = globalThis.Element;
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.Element = Object;

  const makeEl = (tag) => {
    const attrs = new Map();
    const listeners = new Map();
    const node = {
      tagName: String(tag).toUpperCase(),
      className: "",
      hidden: false,
      disabled: false,
      isConnected: true,
      children: [],
      parentElement: null,
      _text: "",
      _value: "",
      set value(v) {
        this._value = String(v ?? "");
      },
      get value() {
        return this._value;
      },
      set textContent(v) {
        this._text = String(v);
        this.children = [];
      },
      get textContent() {
        return this.children.length
          ? this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("")
          : this._text;
      },
      appendChild(c) {
        if (c && typeof c === "object") c.parentElement = this;
        this.children.push(c);
        return c;
      },
      remove() {
        if (this.parentElement) {
          this.parentElement.children = this.parentElement.children.filter((x) => x !== this);
          this.parentElement = null;
        }
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      hasAttribute(k) {
        return attrs.has(k);
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      removeEventListener(ev, fn) {
        const arr = listeners.get(ev);
        if (arr) listeners.set(ev, arr.filter((x) => x !== fn));
      },
      dispatchEvent(ev) {
        for (const fn of listeners.get(ev.type) || []) fn(ev);
      },
      contains(t) {
        if (t === this) return true;
        return this.children.some((c) => c && typeof c === "object" && c.contains?.(t));
      },
      closest() {
        return null;
      },
      focus() {},
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] || null;
      },
      querySelectorAll(sel) {
        const out = [];
        const parts = sel.split(",").map((s) => s.trim());
        const matchesOne = (n, p) => {
          const clean = p.replace(/^:scope\s*>\s*/, "");
          if (clean === "button") return n.tagName === "BUTTON";
          if (clean === "textarea") return n.tagName === "TEXTAREA";
          if (clean === "form") return n.tagName === "FORM";
          const attrVal = clean.match(/^(?:[a-z0-9]+)?\[([^=\]]+)="([^"]+)"\]$/i);
          if (attrVal) {
            const tagPrefix = clean.match(/^([a-z0-9]+)\[/i)?.[1];
            if (tagPrefix && n.tagName !== tagPrefix.toUpperCase()) return false;
            return n.getAttribute?.(attrVal[1]) === attrVal[2];
          }
          return false;
        };
        const walk = (cur) => {
          for (const c of cur.children) {
            if (!c || typeof c !== "object") continue;
            if (parts.some((p) => matchesOne(c, p))) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
    };
    return node;
  };

  const disposables = [];
  try {
    globalThis.document = {
      documentElement: { lang: "zh" },
      body: makeEl("body"),
      createElement: (t) => makeEl(t),
      createTextNode: (t) => String(t),
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    globalThis.window = {
      __t3tbBridge: { call: async () => ({}) },
      addEventListener: () => {},
      removeEventListener: () => {},
      location: { pathname: "/env-1/thread-A", search: "?tab=chat", hash: "" },
      HTMLTextAreaElement: { prototype: {} },
    };

    const { createComposerController } = new Function(
      `"use strict";\n${coreSrc}\n${labelsSrc}\n${composerSrc}\nreturn { createComposerController };`,
    )();

    // 1. Concurrent A -> B switch with detached send: A finishes in background and delivers ONLY to A; B stays clean & can send its own prompt!
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let liveThreadKey = "thread:env-1:A";
    let sendClicksOn = [];
    const detachedSends = [];
    const rememberedPairs = [];
    const pendingTranslations = [];

    const sendBtn = makeEl("button");
    sendBtn.setAttribute("type", "submit");
    sendBtn.click = () => {
      sendClicksOn.push({ threadKey: liveThreadKey, text: ta.value });
    };
    const ta = makeEl("textarea");
    ta.tagName = "TEXTAREA";
    ta.value = "请帮我检查 A 会话的报错";
    const form = makeEl("form");
    form.matches = (s) => s.includes("form");
    form.appendChild(sendBtn);
    form.appendChild(ta);

    const ctrl = createComposerController({
      client: {
        getCachedCatalog: () => null,
        rememberPromptLocal: (orig, eng) => rememberedPairs.push({ orig, eng }),
        translatePrompt: (text) =>
          new Promise((resolve, reject) => {
            pendingTranslations.push({ text, resolve, reject });
          }),
      },
      getSettings: () => ({ mode: "bilingual", translatePrompt: true, driverScope: "claude", showComposerBar: true }),
      updateSettings: () => {},
      getChatContext: () => ({ overlayActive: true, driver: "claude", threadKey: liveThreadKey }),
      findComposer: () => form,
      openSettings: () => {},
      captureOriginSend: () => {
        const boundThread = liveThreadKey;
        return {
          send: async (finalPrompt) => {
            detachedSends.push({ threadKey: boundThread, prompt: finalPrompt });
          },
        };
      },
    });
    disposables.push(ctrl);
    ctrl.sync();
    ctrl.onThreadChange("thread:env-1:A");

    // Hit Enter in Session A
    form.dispatchEvent({
      type: "keydown",
      key: "Enter",
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      repeat: false,
      isComposing: false,
      keyCode: 13,
      preventDefault() {},
      stopImmediatePropagation() {},
    });
    assert.equal(pendingTranslations.length, 1);
    const barEl = form.children.find((c) => c.getAttribute("data-t3tb") === "composer-bar");
    assert.equal(barEl.getAttribute("data-state"), "translating", "Session A bar must show translating state");

    // Switch to Session B while Session A is translating (React reuses same form & textarea!)
    liveThreadKey = "thread:env-1:B";
    ta.value = "请帮我写 B 会话的测试";
    ctrl.onThreadChange("thread:env-1:B");
    assert.equal(barEl.getAttribute("data-state"), null, "Session B bar must NOT inherit Session A's translating state");

    // Immediately submit in Session B concurrently!
    let bIntercepted = false;
    form.dispatchEvent({
      type: "keydown",
      key: "Enter",
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      repeat: false,
      isComposing: false,
      keyCode: 13,
      preventDefault() {
        bIntercepted = true;
      },
      stopImmediatePropagation() {},
    });
    assert.equal(bIntercepted, true, "Session B must NOT be blocked by Session A's in-flight translation");
    assert.equal(pendingTranslations.length, 2);

    // Resolve Session A's translation while user is on Session B!
    pendingTranslations[0].resolve({ translated: "Please check the error in session A." });
    await settleComposer(t);
    assert.equal(ta.value, "请帮我写 B 会话的测试", "Session A's translation must NEVER overwrite Session B's editor");
    assert.equal(sendClicksOn.length, 0, "Session A's translation must NEVER click Send in Session B");
    assert.deepEqual(detachedSends, [{ threadKey: "thread:env-1:A", prompt: "Please check the error in session A." }]);

    // Resolve Session B's translation while user stays on Session B -> sends normally to Session B!
    pendingTranslations[1].resolve({ translated: "Please write tests for session B." });
    await settleComposer(t);
    assert.equal(ta.value, "Please write tests for session B.");
    assert.deepEqual(sendClicksOn, [{ threadKey: "thread:env-1:B", text: "Please write tests for session B." }]);

    // 2. Return to Session A, start translating, switch A -> B -> A, then edit A's editor -> cancels A even before detached send!
    liveThreadKey = "thread:env-1:A";
    ta.value = "原本要发给 A 的中文";
    ctrl.onThreadChange("thread:env-1:A");
    form.dispatchEvent({
      type: "keydown",
      key: "Enter",
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      repeat: false,
      isComposing: false,
      keyCode: 13,
      preventDefault() {},
      stopImmediatePropagation() {},
    });
    assert.equal(pendingTranslations.length, 3);
    // Switch A -> B -> A
    liveThreadKey = "thread:env-1:B";
    ctrl.onThreadChange("thread:env-1:B");
    liveThreadKey = "thread:env-1:A";
    ctrl.onThreadChange("thread:env-1:A");
    assert.equal(barEl.getAttribute("data-state"), "translating", "Returning to A while translating still shows A's spinner");
    // User edits A's draft -> cancels A's translation!
    ta.value = "算了改一下问题";
    form.dispatchEvent({ type: "input", target: ta });
    assert.equal(barEl.getAttribute("data-state"), null, "Editing editor must cancel active translation immediately");
    // Even if user leaves to B and old RPC completes, detached send must NOT fire!
    liveThreadKey = "thread:env-1:B";
    ctrl.onThreadChange("thread:env-1:B");
    pendingTranslations[2].resolve({ translated: "Original Chinese intended for A." });
    await settleComposer(t);
    assert.equal(detachedSends.length, 1, "User-edited cancelled job must NEVER call detachedSend");
    assert.equal(sendClicksOn.length, 1);

    await t.test("IME Enter bypasses translation, failed sends preserve the draft for retry and send raw", async () => {
      const draft = "请检查登录失败原因。\n保留 `auth.ts`。";
      const enter = (extra = {}) => {
        let prevented = false;
        form.dispatchEvent({
          type: "keydown", key: "Enter", keyCode: 13, ...extra,
          preventDefault() { prevented = true; }, stopImmediatePropagation() {},
        });
        return prevented;
      };
      const clickAction = (label) => {
        const action = barEl.querySelectorAll("button").find((button) => button.textContent === label);
        assert.ok(action, `Missing recovery action: ${label}`);
        action.onclick({ preventDefault() {}, stopPropagation() {} });
      };
      ta.value = draft;
      const before = pendingTranslations.length;
      assert.equal(enter({ isComposing: true }), false);
      assert.equal(enter({ keyCode: 229 }), false);
      assert.equal(pendingTranslations.length, before);

      assert.equal(enter(), true);
      pendingTranslations.at(-1).reject(new Error("provider timeout"));
      await settleComposer(t);
      assert.equal(barEl.getAttribute("data-state"), "error");
      assert.equal(ta.value, draft);
      assert.equal(sendClicksOn.length, 1);
      clickAction("重试");
      assert.equal(pendingTranslations.length, before + 2);
      assert.equal(pendingTranslations.at(-1).text, draft);
      pendingTranslations.at(-1).resolve({ translated: "Check login." });
      await settleComposer(t);
      assert.deepEqual(sendClicksOn.slice(1), [{ threadKey: liveThreadKey, text: "Check login." }]);

      ta.value = draft;
      assert.equal(enter(), true);
      pendingTranslations.at(-1).reject(new Error("provider unavailable"));
      await settleComposer(t);
      assert.equal(sendClicksOn.length, 2);
      clickAction("直接发原文");
      await settleComposer(t);
      assert.deepEqual(sendClicksOn.slice(2), [{ threadKey: liveThreadKey, text: draft }]);
      assert.equal(pendingTranslations.length, before + 3);
      assert.equal(detachedSends.length, 1);
      assert.equal(barEl.getAttribute("data-state"), null);
    });

    // 3. Fallback safety nets WITHOUT captureOriginSend:
    //    (a) first-switch when activeThreadKey started null,
    //    (b) silent editor swap even when threadKey stays null,
    //    (c) thread switch during waitTwoFrames() between writeEditorText and triggerNativeSend!
    ctrl.dispose();

    let fallbackKey = null;
    let fallbackClicks = 0;
    const fbResolvers = [];
    const fbTa = makeEl("textarea");
    fbTa.tagName = "TEXTAREA";
    const fbBtn = makeEl("button");
    fbBtn.setAttribute("type", "submit");
    fbBtn.click = () => {
      fallbackClicks += 1;
    };
    const fbForm = makeEl("form");
    fbForm.matches = (s) => s.includes("form");
    fbForm.appendChild(fbBtn);
    fbForm.appendChild(fbTa);

    const fbCtrl = createComposerController({
      client: {
        getCachedCatalog: () => null,
        rememberPromptLocal: () => {},
        translatePrompt: () => new Promise((r) => fbResolvers.push(r)),
      },
      getSettings: () => ({ mode: "bilingual", translatePrompt: true, driverScope: "claude", showComposerBar: false }),
      updateSettings: () => {},
      getChatContext: () => ({ overlayActive: true, driver: "claude", threadKey: fallbackKey }),
      findComposer: () => fbForm,
      openSettings: () => {},
    });
    disposables.push(fbCtrl);
    fbCtrl.sync();

    // 3a. Start with threadKey=null (before any onThreadChange), then switch to thread-B -> must abort!
    fbTa.value = "首次切换测试";
    fbForm.dispatchEvent({ type: "keydown", key: "Enter", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, repeat: false, isComposing: false, keyCode: 13, preventDefault() {}, stopImmediatePropagation() {} });
    fallbackKey = "env-1:thread-B";
    fbCtrl.onThreadChange("env-1:thread-B");
    fbTa.value = "B 的草稿";
    fbResolvers[0]({ translated: "First switch test." });
    await settleComposer(t);
    assert.equal(fbTa.value, "B 的草稿", "First thread switch from null activeThreadKey must NEVER overwrite B");
    assert.equal(fallbackClicks, 0);

    // 3b. Even if threadKey stayed identical (e.g. broken Fiber on future T3), editor content swap blocks overwrite & send!
    fallbackKey = "same-or-broken-key";
    fbCtrl.onThreadChange(fallbackKey);
    fbTa.value = "会话A的中文输入";
    fbForm.dispatchEvent({ type: "keydown", key: "Enter", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, repeat: false, isComposing: false, keyCode: 13, preventDefault() {}, stopImmediatePropagation() {} });
    fbTa.value = "会话B被React静默替换的草稿";
    fbResolvers[1]({ translated: "Chinese input from session A." });
    await settleComposer(t);
    assert.equal(fbTa.value, "会话B被React静默替换的草稿", "Editor snapshot mismatch must block overwriting B even if threadKey failed to change");
    assert.equal(fallbackClicks, 0);

    // 3c. Switch during waitTwoFrames() (after writeEditorText, before triggerNativeSend) must NEVER click Send in B!
    const rafQueue = [];
    globalThis.requestAnimationFrame = (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    fallbackKey = "env-1:thread-A";
    fbCtrl.onThreadChange(fallbackKey);
    fbTa.value = "两帧窗口切会话测试";
    fbForm.dispatchEvent({ type: "keydown", key: "Enter", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, repeat: false, isComposing: false, keyCode: 13, preventDefault() {}, stopImmediatePropagation() {} });
    fbResolvers[2]({ translated: "Two-frame race test." });
    await waitFor(() => rafQueue.length, "first animation frame");
    assert.equal(rafQueue.length, 1, "Should pause on 1st animation frame before sending");
    // Frame 1 runs -> queues Frame 2
    rafQueue.shift()();
    assert.equal(rafQueue.length, 1);
    // User switches to Session B right before Frame 2!
    fallbackKey = "env-1:thread-B";
    fbTa.value = "B 的草稿内容";
    fbCtrl.onThreadChange("env-1:thread-B");
    rafQueue.shift()();
    await nextTurn();
    assert.equal(fallbackClicks, 0, "Switching thread during waitTwoFrames() must NEVER click Send in Session B");
    fbCtrl.dispose();
    t.mock.timers.reset();
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;

    // 4. native-entry.js helpers: getAttachmentTargetKey priority, draftId without envId, captureOriginSend guards & dispatchMode
    const extractEntry = new Function(
      `"use strict";\n${coreSrc}\n${labelsSrc}\n` +
        entrySrc.replace(
          "function startNativeTranslateBridge(injectedCssText) {",
          "function startNativeTranslateBridge(injectedCssText) {\n  if (injectedCssText === '__EXTRACT_CROSS_THREAD__') return { readFiberChatContext, captureOriginSend };",
        ) +
        `\nreturn startNativeTranslateBridge('__EXTRACT_CROSS_THREAD__');`,
    );
    const { readFiberChatContext, captureOriginSend } = extractEntry();

    const sentPayloads = [];
    const mockComposerForm = makeEl("form");
    mockComposerForm.matches = (s) => s.includes("form");
    const mockVqProps = {
      environmentId: null,
      draftId: "draft-99",
      activeThreadId: null,
      phase: "running",
      canSteer: true,
      settings: { sendShortcut: "enter", followUpBehavior: "queue" },
      providerStatuses: [{ instanceId: "c1", driver: "claudeAgent" }],
      lockedProvider: "claudeAgent",
      pendingUserInputs: [],
      pendingApprovals: [],
      activePendingApproval: null,
      editingQueuedAttachments: null,
      sendDisabledReason: null,
      composerRef: {
        current: {
          getAttachmentTargetKey: () => "draft:draft-99",
          hasPendingAttachments: () => false,
          getSendContext: () => ({
            providerAvailable: true,
            answeringPendingUserInput: false,
            prompt: "请修复 bug",
            images: [{ id: "img-1" }],
            files: [],
            terminalContexts: [],
            previewAnnotations: [],
            reviewComments: [],
            threadContexts: [],
            environmentContexts: [],
            shownPendingApprovalIds: [],
          }),
        },
      },
      captureDetachedSend: () => (ev, dispatchMode, submissionIntent, directAnn, override) => {
        sentPayloads.push({ ev, dispatchMode, submissionIntent, directAnn, override });
      },
    };
    mockComposerForm.__reactFiber$t = { tag: 5, memoizedProps: {}, return: { tag: 0, memoizedProps: mockVqProps, return: null } };

    const ctx1 = readFiberChatContext(mockComposerForm);
    assert.equal(ctx1.threadKey, "draft:draft-99", "getAttachmentTargetKey() must be authoritative threadKey");

    const handle = captureOriginSend(mockComposerForm, { isAlternateSend: false });
    assert.ok(handle && typeof handle.send === "function");
    handle.send("Please fix the bug.");
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].dispatchMode, "queue", "Running thread with followUpBehavior='queue' must pass 'queue'");
    assert.equal(sentPayloads[0].submissionIntent, "foreground");
    assert.equal(sentPayloads[0].override.prompt, "Please fix the bug.");
    assert.equal(sentPayloads[0].override.sendContext.prompt, "Please fix the bug.");
    assert.equal(sentPayloads[0].override.sendContext.images.length, 1);

    // Safety guards: pendingUserInputs / isAlternateSend / editingQueuedAttachments must disable detached send
    assert.equal(captureOriginSend(mockComposerForm, { isAlternateSend: true }), null);
    mockVqProps.pendingUserInputs = [{ requestId: "q1" }];
    assert.equal(captureOriginSend(mockComposerForm, { isAlternateSend: false }), null);
    mockVqProps.pendingUserInputs = [];
    mockVqProps.editingQueuedAttachments = [];
    assert.equal(captureOriginSend(mockComposerForm, { isAlternateSend: false }), null);
    mockVqProps.editingQueuedAttachments = null;

    // Draft without environmentId and without getAttachmentTargetKey must still produce distinct draft:<draftId> key
    delete mockVqProps.composerRef;
    const ctx2 = readFiberChatContext(mockComposerForm);
    assert.equal(ctx2.threadKey, "draft:draft-99", "Draft without envId must still get unique draft:<draftId> key");

    // 5. Full native-entry boot: history.pushState hook updates threadKey cleanly and restores on dispose()
    const origPush = function (state, title, url) {
      if (typeof url === "string") globalThis.window.location.pathname = url;
    };
    const origReplace = function (state, title, url) {
      if (typeof url === "string") globalThis.window.location.pathname = url;
    };
    globalThis.window.history = { pushState: origPush, replaceState: origReplace };
    globalThis.window.location = { pathname: "/env-1/thread-A", search: "", hash: "" };
    globalThis.window.localStorage = { getItem: () => null, setItem: () => {} };
    globalThis.document.head = makeEl("head");
    const routes = [];
    const bootEntry = new Function(
      "routes",
      `"use strict";\n${coreSrc}\n${labelsSrc}\n` +
        `function createBridgeClient(){return{getProviders:async()=>({providers:[]}),getCachedCatalog:()=>null,getActiveTransport:()=>"ipc",getPromptLocal:()=>null,lookupPrompt:async()=>({})};}\n` +
        `function createNativeSettingsUI(){return{open(){},syncGeneralEntry(){},dispose(){}};}\n` +
        `function createMessagesController(){return{onThreadChange(key){routes.push(key)},sync(){},dispose(){}};}\n` +
        `${composerSrc}\n${entrySrc}\nstartNativeTranslateBridge("");`,
    );
    bootEntry(routes);
    disposables.push({ dispose: globalThis.window.__t3tbDispose });
    await nextTurn(); // Finish the startup provider refresh before testing history events.
    assert.equal(routes.at(-1), "/env-1/thread-A");
    assert.notEqual(globalThis.window.history.pushState, origPush, "history.pushState must be wrapped while active");
    globalThis.window.history.pushState({}, "", "/env-1/thread-B");
    await waitFor(() => routes.at(-1) === "/env-1/thread-B", "pushState thread change");
    globalThis.window.history.replaceState({}, "", "/env-1/thread-C");
    await waitFor(() => routes.at(-1) === "/env-1/thread-C", "replaceState thread change");
    globalThis.window.__t3tbDispose();
    assert.equal(globalThis.window.history.pushState, origPush, "history.pushState must be restored cleanly on dispose()");
    assert.equal(globalThis.window.history.replaceState, origReplace, "history.replaceState must be restored cleanly on dispose()");
  } finally {
    for (const d of disposables) {
      try {
        d.dispose();
      } catch {
        // Ignore already disposed
      }
    }
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevEl === undefined) delete globalThis.Element;
    else globalThis.Element = prevEl;
  }
});
