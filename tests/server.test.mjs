import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { activate, createTranslateService, stripThinkingTags } from "../server.mjs";
import { createBridgeHttpServer } from "../scripts/bridge-daemon.mjs";

function makeMockCatalog(baseUrl = "https://mock-omp.example.com/v1") {
  const internalProviders = [
    {
      id: "vulture",
      baseUrl,
      api: "openai-completions",
      auth: "apiKey",
      apiKey: "sk-mock-primary",
      hasApiKey: true,
      apiKeySource: "omp:.env (VULTURE_API_KEY)",
      missingEnv: null,
      headers: {},
      models: [
        { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", reasoning: true, thinkingMode: "effort" },
        { id: "glm-5.3-flash", name: "GLM-5.3-Flash", reasoning: true, thinkingMode: "effort" },
      ],
    },
  ];
  return {
    agentDir: "/mock/.omp/agent",
    source: "custom",
    providers: internalProviders.map(({ apiKey: _k, headers: _h, ...p }) => p),
    internalProviders,
    defaultSelection: { providerId: "vulture", modelId: "deepseek-v4.1-flash", reason: "omp:smol" },
    warnings: [],
  };
}

test("translatePrompt + lookupPrompt + cache hit work end-to-end", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "t3tb-srv-prompt-"));
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body, auth: init.headers.authorization });
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [{ message: { content: "Please fix the 401 login error in `src/auth.ts`." } }],
        }),
    };
  };

  const service = createTranslateService({
    dataDir,
    fetchImpl,
    loadCatalog: async () => makeMockCatalog(),
  });

  try {
    const res1 = await service.translatePrompt({
      text: "请修复 `src/auth.ts` 中的 401 登录错误。",
      targetLang: "Simplified Chinese",
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.cached, false);
    assert.equal(res1.providerId, "vulture");
    assert.equal(res1.modelId, "deepseek-v4.1-flash");
    assert.equal(res1.translated, "Please fix the 401 login error in `src/auth.ts`.");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].auth, "Bearer sk-mock-primary");
    assert.equal(calls[0].body.reasoning_effort, "low");

    // Second call hits prompt cache
    const res2 = await service.translatePrompt({
      text: "请修复 `src/auth.ts` 中的 401 登录错误。",
      targetLang: "Simplified Chinese",
    });
    assert.equal(res2.cached, true);
    assert.equal(calls.length, 1);

    // Reverse lookup by English text finds original Chinese
    const lookup = await service.lookupPrompt({ text: res1.translated });
    assert.equal(lookup.original, "请修复 `src/auth.ts` 中的 401 登录错误。");
  } finally {
    await service.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("translateReply uses block JSON mode, retries untranslated blocks, and falls back to backup model", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "t3tb-srv-reply-"));
  let callCount = 0;
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    callCount += 1;
    // Fail primary model on first call with 403 to verify fallback chain
    if (body.model === "deepseek-v4.1-flash") {
      return {
        ok: false,
        status: 403,
        text: async () => JSON.stringify({ error: "quota exceeded" }),
      };
    }
    // Fallback model returns JSON blocks where block 1 was accidentally left in English
    if (body.response_format?.type === "json_object") {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    blocks: ["我更新了认证处理器。", "Run `npm test` to verify everything passes."],
                  }),
                },
              },
            ],
          }),
      };
    }
    // Single-block retry translates the echoed English block
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [{ message: { content: "运行 `npm test` 以验证全部通过。" } }],
        }),
    };
  };

  const service = createTranslateService({
    dataDir,
    fetchImpl,
    loadCatalog: async () => makeMockCatalog(),
  });

  try {
    const source = [
      "I updated the authentication handler.",
      "",
      "```js",
      "console.log('keep verbatim');",
      "```",
      "",
      "Run `npm test` to verify everything passes.",
    ].join("\n");

    const res = await service.translateReply({
      text: source,
      targetLang: "Simplified Chinese",
      providerId: "vulture",
      modelId: "deepseek-v4.1-flash",
      fallbacks: [{ providerId: "vulture", modelId: "glm-5.3-flash" }],
    });

    assert.equal(res.ok, true);
    assert.equal(res.providerId, "vulture");
    assert.equal(res.modelId, "glm-5.3-flash");
    assert.deepEqual(res.translation.blocks, [
      "我更新了认证处理器。",
      "运行 `npm test` 以验证全部通过。",
    ]);
    assert.ok(callCount >= 3);

    // Cache stats & clear
    const stats = await service.getCacheStats();
    assert.equal(stats.replyEntries, 1);
    const cleared = await service.clearCache();
    assert.equal(cleared.clearedReplies, 1);
  } finally {
    await service.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("activate(t3x) registers all expected RPC handlers and cleans up cleanly", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "t3tb-srv-activate-"));
  const handlers = new Map();
  const t3x = {
    id: "t3-translate-bridge",
    version: "0.1.0",
    dataDir,
    log: () => {},
    lang: () => "zh",
    handle(name, fn) {
      handlers.set(name, fn);
      return () => handlers.delete(name);
    },
  };

  try {
    const dispose = activate(t3x);
    for (const expected of [
      "getProviders",
      "upsertProvider",
      "deleteProvider",
      "importFromOmp",
      "getOmpProviders",
      "translatePrompt",
      "translateReply",
      "lookupPrompt",
      "testProvider",
      "getCacheStats",
      "clearCache",
    ]) {
      assert.equal(typeof handlers.get(expected), "function", `Missing RPC handler ${expected}`);
    }
    const stats = await handlers.get("getCacheStats")({});
    assert.equal(stats.ok, true);
    await dispose();
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("bridge-daemon HTTP RPC serves /health, CORS, and /rpc/* for Windows T3 + WSL backend", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "t3tb-daemon-test-"));
  const service = createTranslateService({
    dataDir,
    loadCatalog: async () => makeMockCatalog(),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [{ message: { content: "Check the WSL bridge daemon." } }],
        }),
    }),
  });

  const daemon = createBridgeHttpServer({ host: "127.0.0.1", port: 0, service, log: () => {} });
  try {
    const { port } = await daemon.start();
    const base = `http://127.0.0.1:${port}`;

    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    const healthJson = await health.json();
    assert.equal(healthJson.ok, true);

    const optRes = await fetch(`${base}/rpc/getOmpProviders`, {
      method: "OPTIONS",
      headers: { Origin: "http://127.0.0.1:3773" },
    });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get("access-control-allow-origin"), "http://127.0.0.1:3773");

    const ompRes = await fetch(`${base}/rpc/getOmpProviders`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-T3TB-Client": "1",
        Origin: "http://127.0.0.1:3773",
      },
      body: JSON.stringify({}),
    });
    const ompJson = await ompRes.json();
    assert.equal(ompJson.ok, true);
    assert.equal(ompJson.result.providers[0].id, "vulture");

    const trRes = await fetch(`${base}/rpc/translatePrompt`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-T3TB-Client": "1",
      },
      body: JSON.stringify({ text: "检查 WSL 桥接服务。" }),
    });
    const trJson = await trRes.json();
    assert.equal(trJson.ok, true);
    assert.equal(trJson.result.translated, "Check the WSL bridge daemon.");

    // P0 #2 Security regressions: block Origin: null, evil origins, text/plain CSRF, and missing custom header
    const nullOriginRes = await fetch(`${base}/rpc/getOmpProviders`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-T3TB-Client": "1",
        Origin: "null",
      },
      body: JSON.stringify({}),
    });
    assert.equal(nullOriginRes.status, 403);

    const evilOriginRes = await fetch(`${base}/rpc/getOmpProviders`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-T3TB-Client": "1",
        Origin: "https://evil.example.com",
      },
      body: JSON.stringify({}),
    });
    assert.equal(evilOriginRes.status, 403);

    const missingHeaderRes = await fetch(`${base}/rpc/getOmpProviders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(missingHeaderRes.status, 403);

    const textPlainRes = await fetch(`${base}/rpc/getOmpProviders`, {
      method: "POST",
      headers: { "content-type": "text/plain", "X-T3TB-Client": "1" },
      body: "{}",
    });
    assert.equal(textPlainRes.status, 415);
  } finally {
    await daemon.close();
    await service.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("P1 #7 & P2 #9 regressions: inflight dedupe, model-scoped cache, and batched long-reply translation", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "t3tb-srv-batch-"));
  let upstreamCalls = 0;
  const fetchImpl = async (_url, init) => {
    upstreamCalls += 1;
    const body = JSON.parse(init.body);
    await new Promise((r) => setTimeout(r, 25));
    if (body.response_format?.type === "json_object") {
      const blocks = JSON.parse(body.messages[1].content);
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    blocks: blocks.map((b, idx) => `[${body.model}] 译文${idx}: ${b.slice(0, 8)}`),
                  }),
                },
              },
            ],
          }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [{ message: { content: `[${body.model}] 译文` } }],
        }),
    };
  };

  const service = createTranslateService({
    dataDir,
    fetchImpl,
    loadCatalog: async () => makeMockCatalog(),
  });

  try {
    // 1. Concurrent identical translateReply calls share one inflight upstream request
    const longReply = Array.from(
      { length: 14 },
      (_, i) => `This is paragraph ${i + 1} explaining the implementation in detail.`,
    ).join("\n\n");

    const [r1, r2] = await Promise.all([
      service.translateReply({ text: longReply, providerId: "vulture", modelId: "deepseek-v4.1-flash" }),
      service.translateReply({ text: longReply, providerId: "vulture", modelId: "deepseek-v4.1-flash" }),
    ]);
    assert.equal(r1.translation.blocks.length, 14);
    assert.deepEqual(r1.translation.blocks, r2.translation.blocks);
    // 14 blocks split into 2 batches (10 + 4), deduped across both concurrent callers -> exactly 2 upstream calls!
    assert.equal(upstreamCalls, 2);

    // 2. Switching to another model does NOT return stale deepseek cache
    const r3 = await service.translateReply({ text: longReply, providerId: "vulture", modelId: "glm-5.3-flash" });
    assert.equal(r3.cached, false);
    assert.match(r3.translation.blocks[0], /\[glm-5\.3-flash\]/);
    assert.equal(upstreamCalls, 4);
  } finally {
    await service.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("Pass-2 #6 regressions: stripThinkingTags strips unclosed <think> and single-block reply retries untranslated echo", async () => {
  // Unclosed <think> never leaks raw reasoning
  assert.equal(stripThinkingTags("<think>secret chain of thought without closing tag"), "");
  assert.equal(stripThinkingTags("Hello world\n<think>trailing unclosed reasoning"), "Hello world");
  assert.equal(stripThinkingTags("prefix reasoning</think>\nFinal English prompt"), "Final English prompt");
  assert.equal(stripThinkingTags("<think>hidden</think>\nTranslated text"), "Translated text");

  // Single-paragraph reply echoed in English triggers strict retry and succeeds
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "t3tb-srv-single-"));
  let calls = 0;
  const service = createTranslateService({
    dataDir,
    loadCatalog: async () => makeMockCatalog(),
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              choices: [{ message: { content: "I fixed the login timeout in the auth middleware." } }],
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [{ message: { content: "我修复了认证中间件中的登录超时问题。" } }],
          }),
      };
    },
  });

  try {
    const res = await service.translateReply({
      text: "I fixed the login timeout in the auth middleware.",
      targetLang: "Simplified Chinese",
    });
    assert.equal(calls, 2);
    assert.equal(res.translation.whole, "我修复了认证中间件中的登录超时问题。");
  } finally {
    await service.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("Pass-3 regressions: chipLabels persisted to disk, prose-wrapped JSON blocks parsed, and dispose flushes cache", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "t3tb-srv-p3-"));
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.response_format?.type === "json_object") {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [
              {
                message: {
                  content: 'Sure! Here is the JSON:\n{"blocks": ["修复完成。", "测试通过。"]}\nDone.',
                },
              },
            ],
          }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [{ message: { content: "Please fix login 401 in [[T3_REF_0]]" } }],
        }),
    };
  };

  const service = createTranslateService({
    dataDir,
    fetchImpl,
    loadCatalog: async () => makeMockCatalog(),
  });

  try {
    // 1. Prompt with @file chip persists expanded label mapping to disk
    const pRes = await service.translatePrompt({
      text: "[[T3_REF_0]] 请修复登录 401",
      chipLabels: ["@src/auth.ts"],
    });
    assert.equal(pRes.ok, true);

    // 2. Prose-wrapped JSON response parses cleanly without whole-document fallback
    const rRes = await service.translateReply({
      text: "Fix complete.\n\nTests passed.",
    });
    assert.deepEqual(rRes.translation.blocks, ["修复完成。", "测试通过。"]);

    // 3. dispose() flushes debounced cache immediately so a fresh service instance loads it
    await service.dispose();

    const reloaded = createTranslateService({
      dataDir,
      fetchImpl: async () => {
        throw new Error("Should not hit upstream on cache reload");
      },
      loadCatalog: async () => makeMockCatalog(),
    });
    try {
      const hit = await reloaded.lookupPrompt({ text: "Please fix login 401 in @src/auth.ts" });
      assert.equal(hit.original, "@src/auth.ts 请修复登录 401");
    } finally {
      await reloaded.dispose();
    }
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("Pass-4 regressions: prompt cache hit persists new chipLabels, URL suffix dedup, and daemon returns 413/400/t3code-dev origin", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "t3tb-srv-p4-"));
  const requestedUrls = [];
  const catalogWithFullEndpoint = () => {
    const base = makeMockCatalog("https://mock-omp.example.com/v1/chat/completions");
    return base;
  };
  const service = createTranslateService({
    dataDir,
    loadCatalog: async () => catalogWithFullEndpoint(),
    fetchImpl: async (url) => {
      requestedUrls.push(url);
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [{ message: { content: "Check [[T3_REF_0]] carefully" } }],
          }),
      };
    },
  });

  const daemon = createBridgeHttpServer({ host: "127.0.0.1", port: 0, service, log: () => {} });
  try {
    // 1. Endpoint URL ending with /chat/completions must NOT become /chat/completions/chat/completions
    const first = await service.translatePrompt({
      text: "请仔细检查 [[T3_REF_0]]",
      chipLabels: ["@src/a.ts"],
    });
    assert.equal(first.cached, false);
    assert.equal(requestedUrls[0], "https://mock-omp.example.com/v1/chat/completions");

    // 2. Cache hit with a DIFFERENT chipLabels file still persists the new expanded display pair
    const second = await service.translatePrompt({
      text: "请仔细检查 [[T3_REF_0]]",
      chipLabels: ["@src/b.ts"],
    });
    assert.equal(second.cached, true);
    const lookupB = await service.lookupPrompt({ text: "Check @src/b.ts carefully" });
    assert.equal(lookupB.original, "请仔细检查 @src/b.ts");

    // 3. Daemon allows t3code-dev://app, returns 400 on invalid JSON, and 413 on oversized body
    const { port } = await daemon.start();
    const base = `http://127.0.0.1:${port}`;

    const devRes = await fetch(`${base}/rpc/getOmpProviders`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-T3TB-Client": "1", Origin: "t3code-dev://app" },
      body: "{}",
    });
    assert.equal(devRes.status, 200);
    assert.equal(devRes.headers.get("access-control-allow-origin"), "t3code-dev://app");

    const badJson = await fetch(`${base}/rpc/getOmpProviders`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-T3TB-Client": "1" },
      body: "{not-json",
    });
    assert.equal(badJson.status, 400);

    const tooBig = await fetch(`${base}/rpc/getOmpProviders`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-T3TB-Client": "1" },
      body: JSON.stringify({ pad: "x".repeat(600 * 1024) }),
    });
    assert.equal(tooBig.status, 413);
  } finally {
    await daemon.close();
    await service.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("Pass-5 regressions: effort thinking priority, staged 400 downgrade keeping json_object, and vendor fallback", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "t3tb-srv-p5-"));
  const sentBodies = [];

  const mockCatalog = {
    agentDir: "/mock/.omp/agent",
    source: "custom",
    providers: [],
    internalProviders: [
      {
        id: "gateway",
        baseUrl: "https://gateway.example.com/v1",
        api: "openai-completions",
        auth: "apiKey",
        apiKey: "sk-gw",
        hasApiKey: true,
        apiKeySource: "mock",
        missingEnv: null,
        headers: {},
        models: [
          {
            id: "deepseek-effort-none",
            name: "DeepSeek Effort None",
            reasoning: true,
            thinkingMode: "effort",
            thinkingEfforts: ["none", "low", "high"],
          },
          {
            id: "deepseek-vendor-direct",
            name: "DeepSeek Vendor Direct",
            reasoning: true,
            thinkingMode: null,
            thinkingEfforts: null,
          },
        ],
      },
    ],
    defaultSelection: { providerId: "gateway", modelId: "deepseek-effort-none", reason: "mock" },
    warnings: [],
  };

  const service = createTranslateService({
    dataDir,
    loadCatalog: async () => mockCatalog,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      sentBodies.push(body);
      // Simulate gateway rejecting `thinking` parameter on deepseek-vendor-direct while supporting json_object!
      if (body.thinking) {
        return {
          ok: false,
          status: 400,
          text: async () => JSON.stringify({ error: "Unknown parameter: thinking" }),
        };
      }
      if (body.response_format?.type === "json_object") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              choices: [{ message: { content: JSON.stringify({ blocks: ["块一。", "块二。"] }) } }],
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content: "Translated." } }] }),
      };
    },
  });

  try {
    // 1. Model with thinkingMode: "effort" + efforts including "none" sends reasoning_effort: "none"
    const p1 = await service.translatePrompt({
      text: "测试 effort none 模式",
      providerId: "gateway",
      modelId: "deepseek-effort-none",
    });
    assert.equal(p1.ok, true);
    assert.equal(sentBodies[0].reasoning_effort, "none");
    assert.equal(sentBodies[0].thinking, undefined);

    // 2. Vendor DeepSeek without effort mode sends thinking:{type:"disabled"}; on 400, staged retry keeps json_object!
    const r2 = await service.translateReply({
      text: "First paragraph.\n\nSecond paragraph.",
      providerId: "gateway",
      modelId: "deepseek-vendor-direct",
    });
    assert.deepEqual(r2.translation.blocks, ["块一。", "块二。"]);
    // Attempt 1 sent thinking + json_object -> 400; Attempt 2 dropped thinking while KEEPING json_object -> 200!
    assert.deepEqual(sentBodies[1].thinking, { type: "disabled" });
    assert.deepEqual(sentBodies[1].response_format, { type: "json_object" });
    assert.equal(sentBodies[2].thinking, undefined);
    assert.deepEqual(sentBodies[2].response_format, { type: "json_object" });
  } finally {
    await service.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("Pass-7 regression: dropped chip placeholder & multiline prompt still resolve via lookupPrompt on disk", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "t3tb-srv-p7-"));
  const service = createTranslateService({
    dataDir,
    loadCatalog: async () => makeMockCatalog(),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [{ message: { content: "Please inspect [[T3_REF_0]]\nand add unit tests." } }],
        }),
    }),
  });

  try {
    // Original has 2 chips across multiple lines; mock model dropped [[T3_REF_1]]
    const res = await service.translatePrompt({
      text: "请检查 [[T3_REF_0]]\n并运行 [[T3_REF_1]] 补测。",
      chipLabels: ["@src/auth.ts", "$review"],
    });
    assert.equal(res.ok, true);

    // Server cache must match composer.js's reconciled sent text (missing chip prepended, newlines preserved!)
    const hit = await service.lookupPrompt({
      text: "$review Please inspect @src/auth.ts\nand add unit tests.",
    });
    assert.equal(hit.original, "请检查 @src/auth.ts\n并运行 $review 补测。");
  } finally {
    await service.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("Independent provider store: works without OMP, persists providers.json (masked API key), supports CRUD + one-shot OMP import", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "t3tb-srv-indep-"));
  const emptyOmp = async () => ({
    agentDir: "/nonexistent/.omp/agent",
    source: "none",
    providers: [],
    internalProviders: [],
    defaultSelection: { providerId: "", modelId: "", reason: "none" },
    warnings: [],
  });

  const sentAuthHeaders = [];
  const fetchImpl = async (_url, init) => {
    sentAuthHeaders.push(init.headers?.authorization || "");
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: "Fix database lock contention." } }] }),
    };
  };

  try {
    // 1. Cold start with ZERO OMP: plugin starts empty cleanly and allows manual provider creation
    const svc1 = createTranslateService({ dataDir, fetchImpl, loadCatalog: emptyOmp });
    const initSnap = await svc1.getProviders();
    assert.equal(initSnap.ok, true);
    assert.deepEqual(initSnap.providers, []);

    // Add a manual DeepSeek provider
    const added = await svc1.upsertProvider({
      id: "my-deepseek",
      baseUrl: "https://api.deepseek.com/v1",
      api: "openai-completions",
      auth: "apiKey",
      apiKey: "sk-secret-deepseek-9876",
      models: [{ id: "deepseek-chat", name: "DeepSeek Chat", reasoning: false }],
    });
    assert.equal(added.ok, true);
    assert.equal(added.providers.length, 1);
    assert.equal(added.providers[0].id, "my-deepseek");
    assert.equal(added.providers[0].hasApiKey, true);
    assert.equal(added.providers[0].apiKey, undefined, "Sanitized provider must NEVER leak plaintext apiKey");
    assert.match(added.providers[0].apiKeyMasked, /9876$/);

    // Edit provider leaving apiKey blank -> preserves saved secret!
    const edited = await svc1.upsertProvider({
      originalId: "my-deepseek",
      id: "deepseek-prod",
      baseUrl: "https://api.deepseek.com/v1",
      api: "openai-completions",
      auth: "apiKey",
      apiKey: "",
      models: [
        { id: "deepseek-chat", name: "DeepSeek Chat" },
        { id: "deepseek-reasoner", name: "DeepSeek R1", reasoning: true },
      ],
    });
    assert.equal(edited.providers.length, 1);
    assert.equal(edited.providers[0].id, "deepseek-prod");
    assert.equal(edited.providers[0].hasApiKey, true);
    assert.equal(edited.defaultSelection.providerId, "deepseek-prod");

    // Translate strictly via plugin-owned providers.json (zero OMP!)
    const tr = await svc1.translatePrompt({ text: "修复数据库锁竞争问题。" });
    assert.equal(tr.ok, true);
    assert.equal(tr.providerId, "deepseek-prod");
    assert.equal(tr.translated, "Fix database lock contention.");
    assert.equal(sentAuthHeaders[0], "Bearer sk-secret-deepseek-9876");
    await svc1.dispose();

    // 2. Verify providers.json persisted cleanly on disk (mode 0600 on POSIX) and reloads with zero OMP calls
    const storePath = path.join(dataDir, "providers.json");
    const st = await fs.stat(storePath);
    if (process.platform !== "win32") {
      assert.equal(st.mode & 0o077, 0, "providers.json must restrict group/other permissions");
    }

    let ompCallCount = 0;
    const svc2 = createTranslateService({
      dataDir,
      fetchImpl,
      loadCatalog: async () => {
        ompCallCount += 1;
        return makeMockCatalog();
      },
    });
    const reloaded = await svc2.getProviders();
    assert.equal(ompCallCount, 0, "Once providers.json exists, normal startup must NEVER call OMP loader");
    assert.equal(reloaded.providers.length, 1);
    assert.equal(reloaded.providers[0].id, "deepseek-prod");

    // 3. Explicit one-shot importFromOmp merges OMP providers WITHOUT wiping manual providers
    const imported = await svc2.importFromOmp({ overwriteExisting: true });
    assert.equal(ompCallCount, 1);
    assert.equal(imported.importedCount, 1);
    assert.deepEqual(
      imported.providers.map((p) => p.id).sort(),
      ["deepseek-prod", "vulture"],
    );

    // 4. Delete a provider cleanly updates registry & defaultSelection
    const afterDel = await svc2.deleteProvider({ id: "deepseek-prod" });
    assert.deepEqual(
      afterDel.providers.map((p) => p.id),
      ["vulture"],
    );
    assert.equal(afterDel.defaultSelection.providerId, "vulture");
    await svc2.dispose();
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("First-run OMP auto-seed materializes providers.json and stays decoupled even if OMP disappears", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "t3tb-srv-seed-"));
  let ompAvailable = true;
  const loadOmp = async () => {
    if (!ompAvailable) throw new Error("OMP removed");
    return makeMockCatalog();
  };

  try {
    const svc1 = createTranslateService({ dataDir, loadCatalog: loadOmp });
    const snap1 = await svc1.getProviders();
    assert.equal(snap1.providers.length, 1);
    assert.equal(snap1.providers[0].id, "vulture");
    await svc1.dispose();

    // Remove OMP completely -> second boot still loads materialized providers.json without error
    ompAvailable = false;
    const svc2 = createTranslateService({ dataDir, loadCatalog: loadOmp });
    const snap2 = await svc2.getProviders();
    assert.equal(snap2.providers.length, 1);
    assert.equal(snap2.providers[0].id, "vulture");
    assert.equal(snap2.providers[0].hasApiKey, true);
    await svc2.dispose();
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("Concurrent cold-start ensureLoaded race coalesces OMP seeding without empty-provider errors", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "t3tb-srv-race-"));
  let ompCallCount = 0;
  const svc = createTranslateService({
    dataDir,
    loadCatalog: async () => {
      ompCallCount += 1;
      await new Promise((r) => setTimeout(r, 80));
      return makeMockCatalog();
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: "Translated OK." } }] }),
    }),
  });

  try {
    const [cat, promptRes, replyRes] = await Promise.all([
      svc.getProviders(),
      svc.translatePrompt({ text: "并发冷启动测试" }),
      svc.translateReply({ text: "Concurrent cold start reply test." }),
    ]);
    assert.equal(ompCallCount, 1, "Concurrent cold-start calls must share a single loadPromise");
    assert.equal(cat.providers.length, 1);
    assert.equal(promptRes.ok, true);
    assert.equal(promptRes.providerId, "vulture");
    assert.equal(replyRes.ok, true);
    assert.equal(replyRes.providerId, "vulture");
  } finally {
    await svc.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("Stale providerId falls back to defaultSelection and fallback results persist under primary disk cache keys", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "t3tb-srv-fbcache-"));
  const makeTwoProviderCatalog = () => ({
    agentDir: dataDir,
    source: "mock",
    providers: [
      { id: "primary-down", baseUrl: "https://down.example/v1", api: "openai-completions", hasApiKey: true, models: [{ id: "m1" }] },
      { id: "backup-ok", baseUrl: "https://ok.example/v1", api: "openai-completions", hasApiKey: true, models: [{ id: "m2" }] },
    ],
    internalProviders: [
      { id: "primary-down", baseUrl: "https://down.example/v1", api: "openai-completions", apiKey: "k1", hasApiKey: true, headers: {}, models: [{ id: "m1" }] },
      { id: "backup-ok", baseUrl: "https://ok.example/v1", api: "openai-completions", apiKey: "k2", hasApiKey: true, headers: {}, models: [{ id: "m2" }] },
    ],
    defaultSelection: { providerId: "backup-ok", modelId: "m2", reason: "omp:smol" },
    warnings: [],
  });

  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes("down.example")) {
      return { ok: false, status: 503, text: async () => "unavailable" };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: "Fallback translation." } }] }),
    };
  };

  try {
    const svc1 = createTranslateService({ dataDir, loadCatalog: async () => makeTwoProviderCatalog(), fetchImpl });
    // 1. Stale ghost providerId must fall back to defaultSelection ("backup-ok/m2"), NOT internalProviders[0] ("primary-down/m1")
    const staleRes = await svc1.translatePrompt({ text: "测试过期供应商回退", providerId: "ghost" });
    assert.equal(staleRes.providerId, "backup-ok");
    assert.equal(staleRes.modelId, "m2");
    assert.equal(calls.some((u) => u.includes("down.example")), false);

    // 2. Real primary failure -> fallback succeeds & saves under both primary and used keys
    calls.length = 0;
    const pFb = await svc1.translatePrompt({
      text: "主挂备活缓存测试",
      providerId: "primary-down",
      modelId: "m1",
      fallbacks: [{ providerId: "backup-ok", modelId: "m2" }],
    });
    assert.equal(pFb.providerId, "backup-ok");
    const rFb = await svc1.translateReply({
      text: "Primary down fallback reply caching test.",
      providerId: "primary-down",
      modelId: "m1",
      fallbacks: [{ providerId: "backup-ok", modelId: "m2" }],
    });
    assert.equal(rFb.providerId, "backup-ok");
    await svc1.dispose();

    // 3. Fresh service instance hits disk cache directly with zero fetches to broken primary
    calls.length = 0;
    const svc2 = createTranslateService({ dataDir, loadCatalog: async () => makeTwoProviderCatalog(), fetchImpl });
    const pHit = await svc2.translatePrompt({
      text: "主挂备活缓存测试",
      providerId: "primary-down",
      modelId: "m1",
      fallbacks: [{ providerId: "backup-ok", modelId: "m2" }],
    });
    const rHit = await svc2.translateReply({
      text: "Primary down fallback reply caching test.",
      providerId: "primary-down",
      modelId: "m1",
      fallbacks: [{ providerId: "backup-ok", modelId: "m2" }],
    });
    assert.equal(pHit.cached, true);
    assert.equal(rHit.cached, true);
    assert.equal(calls.length, 0, "Disk cache hit for fallback result must make zero network calls");
    await svc2.dispose();
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("thinkingMode 'none', query-string baseUrl pathname joining, and bridge-daemon non-object JSON rejection", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "t3tb-srv-url-"));
  const sentUrls = [];
  const sentBodies = [];
  const svc = createTranslateService({
    dataDir,
    loadCatalog: async () => ({
      agentDir: dataDir,
      source: "mock",
      providers: [
        {
          id: "azure-ds",
          baseUrl: "https://api.deepseek.com/v1?api-version=2024-10-21",
          api: "openai-completions",
          hasApiKey: true,
          models: [{ id: "deepseek-none", thinkingMode: "none" }],
        },
      ],
      internalProviders: [
        {
          id: "azure-ds",
          baseUrl: "https://api.deepseek.com/v1?api-version=2024-10-21",
          api: "openai-completions",
          apiKey: "k-test",
          hasApiKey: true,
          headers: {},
          models: [{ id: "deepseek-none", thinkingMode: "none" }],
        },
      ],
      defaultSelection: { providerId: "azure-ds", modelId: "deepseek-none", reason: "mock" },
      warnings: [],
    }),
    fetchImpl: async (url, init) => {
      sentUrls.push(url);
      sentBodies.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content: "No thinking param." } }] }),
      };
    },
  });

  const daemon = createBridgeHttpServer({ host: "127.0.0.1", port: 0, service: svc, log: () => {} });
  try {
    const res = await svc.translatePrompt({ text: "测试 none 思考策略与查询参数 URL" });
    assert.equal(res.ok, true);
    assert.equal(sentUrls[0], "https://api.deepseek.com/v1/chat/completions?api-version=2024-10-21");
    assert.equal(sentBodies[0].thinking, undefined);
    assert.equal(sentBodies[0].reasoning_effort, undefined);

    const { port } = await daemon.start();
    const arrRes = await fetch(`http://127.0.0.1:${port}/rpc/getProviders`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-T3TB-Client": "1" },
      body: "[]",
    });
    assert.equal(arrRes.status, 400);
    const arrJson = await arrRes.json();
    assert.match(arrJson.error, /object/i);
  } finally {
    await daemon.close();
    await svc.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
