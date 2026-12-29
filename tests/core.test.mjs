import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function loadCore() {
  const src = await fs.readFile(path.join(rootDir, "core.js"), "utf8");
  const factory = new Function(
    `"use strict";\n${src}\nreturn {
      DEFAULT_SETTINGS, normalizeSettings, parseThreadKey, isDriverEnabled, parseExtraBodyJson,
      hashText, stripCode, normalizeForMatch, normalizeWhitespace,
      isMostlyEnglish, isPureSlashCommand,
      shouldTranslatePrompt, shouldTranslateReply,
      splitBlocks, hasUnclosedCodeFence, extractJsonObject, batchBlocks, needsTranslation, untranslatedBlock,
      layoutReply, buildTranslatedOnlyMarkdown,
      toEnglishPrompt, blocksPrompt, wholePrompt,
      replyCacheKey, promptCacheKey,
      isBlockedAddressHost, assertHttpUrl
    };`,
  );
  return factory();
}

test("language detection handles Chinese, mixed technical prompts, English replies, and pure code", async () => {
  const core = await loadCore();

  assert.equal(core.isMostlyEnglish("请帮我排查 auth.ts 里登录返回 401 的问题"), false);
  assert.equal(core.isMostlyEnglish("把 getUserProfileById 和 fetchSessionToken 合并成一个函数"), false);
  assert.equal(core.isMostlyEnglish("Fix the race condition in auth.ts where refreshToken fails"), true);
  assert.equal(core.isMostlyEnglish("```ts\nconst x = 1;\n```"), undefined);
  assert.equal(core.isMostlyEnglish("`npm run test`"), undefined);

  assert.equal(core.shouldTranslatePrompt("请重构这个模块的错误处理", core.DEFAULT_SETTINGS), true);
  assert.equal(core.shouldTranslatePrompt("Refactor error handling in this module", core.DEFAULT_SETTINGS), false);
  assert.equal(core.shouldTranslatePrompt("/compact", core.DEFAULT_SETTINGS), false);
  assert.equal(core.shouldTranslatePrompt("/model sonnet", core.DEFAULT_SETTINGS), false);

  assert.equal(
    core.shouldTranslateReply("I updated the handler to retry transient 5xx responses.", core.DEFAULT_SETTINGS),
    true,
  );
  assert.equal(core.shouldTranslateReply("我已经修复了这个竞态条件。", core.DEFAULT_SETTINGS), false);
});

test("splitBlocks preserves fenced code blocks and builds translated-only & bilingual layouts", async () => {
  const core = await loadCore();
  const md = [
    "Here is the fix for the token refresh:",
    "",
    "```ts",
    "export async function refresh() {",
    "  return fetch('/api/refresh');",
    "}",
    "```",
    "",
    "Run `npm test` to verify.",
  ].join("\n");

  const blocks = core.splitBlocks(md);
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0].isCode, false);
  assert.equal(blocks[1].isCode, true);
  assert.equal(blocks[2].isCode, false);

  const translatable = blocks.filter(core.needsTranslation);
  assert.equal(translatable.length, 2);

  const translation = {
    blocks: ["以下是令牌刷新的修复方案：", "运行 `npm test` 进行验证。"],
  };

  const onlyMd = core.buildTranslatedOnlyMarkdown(md, translation);
  assert.match(onlyMd, /以下是令牌刷新的修复方案：/);
  assert.match(onlyMd, /export async function refresh\(\)/);
  assert.match(onlyMd, /运行 `npm test` 进行验证。/);
  assert.doesNotMatch(onlyMd, /Here is the fix/);

  const bilingual = core.layoutReply(md, translation, "bilingual", "original-first", true);
  assert.match(bilingual, /Here is the fix[\s\S]*> 以下是令牌刷新的修复方案：/);
  assert.match(bilingual, /export async function refresh\(\)/);
});

test("driver scoping defaults to claude only and supports custom/all", async () => {
  const core = await loadCore();

  assert.equal(core.isDriverEnabled("claude", core.DEFAULT_SETTINGS), true);
  assert.equal(core.isDriverEnabled("codex", core.DEFAULT_SETTINGS), false);
  assert.equal(core.isDriverEnabled("claude", { ...core.DEFAULT_SETTINGS, mode: "off" }), false);
  assert.equal(core.isDriverEnabled("codex", { ...core.DEFAULT_SETTINGS, driverScope: "all" }), true);
  assert.equal(
    core.isDriverEnabled("antigravity", {
      ...core.DEFAULT_SETTINGS,
      driverScope: "custom",
      enabledDrivers: ["claude", "antigravity"],
    }),
    true,
  );
});

test("assertHttpUrl blocks SSRF metadata hosts and credentials while allowing normal & local endpoints", async () => {
  const core = await loadCore();

  assert.equal(core.assertHttpUrl("https://api.deepseek.com/v1/"), "https://api.deepseek.com/v1");
  assert.equal(core.assertHttpUrl("http://127.0.0.1:11434/v1"), "http://127.0.0.1:11434/v1");
  assert.throws(() => core.assertHttpUrl("http://169.254.169.254/latest/meta-data"), /blocked host/i);
  assert.throws(() => core.assertHttpUrl("https://user:pass@api.example.com/v1"), /credentials/i);
  assert.throws(() => core.assertHttpUrl("file:///etc/passwd"), /http or https/i);
});

test("P0/P1/P2/P3 regressions: parseThreadKey, normalizeForMatch, nested 4-backtick stripCode, model-scoped cache keys, and batchBlocks", async () => {
  const core = await loadCore();

  // P0 #1: parseThreadKey handles T3 0.1.17 `${envId}:${threadId}` format (including colons inside envId)
  assert.deepEqual(core.parseThreadKey("env-local:thread-abc-123", "env-local"), {
    environmentId: "env-local",
    threadId: "thread-abc-123",
  });
  assert.deepEqual(core.parseThreadKey("wsl:ubuntu:thread-xyz", "wsl:ubuntu"), {
    environmentId: "wsl:ubuntu",
    threadId: "thread-xyz",
  });
  assert.deepEqual(core.parseThreadKey(null, "env-local"), {
    environmentId: "env-local",
    threadId: null,
  });

  // P1 #5: normalizeForMatch aligns Markdown source with rendered plain text
  const md = "### Summary\n\nI updated **auth.ts** and `login()` for [docs](https://example.com).";
  const rendered = "Summary\nI updated auth.ts and login() for docs.";
  assert.equal(core.normalizeForMatch(md), core.normalizeForMatch(rendered));

  // P3 #12: stripCode handles 4-backtick fences wrapping 3-backtick inner blocks without eating outer prose
  const nested = [
    "Here is how to write a markdown example:",
    "",
    "````markdown",
    "```js",
    "const a = 1;",
    "```",
    "````",
    "",
    "This trailing English explanation must remain visible to stripCode.",
  ].join("\n");
  const stripped = core.stripCode(nested);
  assert.match(stripped, /Here is how to write/);
  assert.match(stripped, /trailing English explanation/);
  assert.doesNotMatch(stripped, /const a = 1/);

  // P1 #7: cache keys differ when switching provider or model
  const k1 = core.replyCacheKey("Simplified Chinese", "Hello world", "vulture", "deepseek-v4.1-flash");
  const k2 = core.replyCacheKey("Simplified Chinese", "Hello world", "vulture", "glm-5.3-flash");
  assert.notEqual(k1, k2);

  // P2 #9: batchBlocks partitions large block arrays cleanly
  const many = Array.from({ length: 23 }, (_, i) => `Paragraph ${i + 1} with some English content.`);
  const batches = core.batchBlocks(many, { maxBlocks: 10, maxChars: 3500 });
  assert.equal(batches.length, 3);
  assert.deepEqual(batches.map((b) => b.length), [10, 10, 3]);
});

test("Pass-3 regressions: hasUnclosedCodeFence & extractJsonObject with prose wrappers", async () => {
  const core = await loadCore();

  assert.equal(core.hasUnclosedCodeFence("请看这段代码：\n```ts\nconst a = 1;"), true);
  assert.equal(core.hasUnclosedCodeFence("请看这段代码：\n```ts\nconst a = 1;\n```"), false);
  assert.equal(core.hasUnclosedCodeFence("````md\n```js\n1\n```\n"), true);
  assert.equal(core.hasUnclosedCodeFence("````md\n```js\n1\n```\n````"), false);

  const wrapped = 'Here is the translated JSON:\n```json\n{"blocks": ["第一段", "第二段"]}\n```\nHope this helps!';
  assert.deepEqual(core.extractJsonObject(wrapped), { blocks: ["第一段", "第二段"] });
});

test("Pass-4 regressions: balanced extractJsonObject with prose braces & extended SSRF host blocking", async () => {
  const core = await loadCore();

  const tricky =
    'Note: I kept placeholders like {id} and {name} intact.\n```json\n{"blocks": ["修复 `{id}` 的参数校验", "完成。"]}\n```\nDone with {result}.';
  assert.deepEqual(core.extractJsonObject(tricky), { blocks: ["修复 `{id}` 的参数校验", "完成。"] });

  const unenclosed = 'Preamble with {foo} token -> {"blocks": ["已译 {x}"] } trailing {bar}';
  assert.deepEqual(core.extractJsonObject(unenclosed), { blocks: ["已译 {x}"] });

  assert.throws(() => core.assertHttpUrl("http://100.100.100.200/latest/meta-data"), /blocked host/i);
  assert.throws(() => core.assertHttpUrl("http://metadata.google.internal/computeMetadata/v1"), /blocked host/i);
  assert.throws(() => core.assertHttpUrl("http://metadata.goog/computeMetadata"), /blocked host/i);
});

test("Native T3 driver normalization maps claudeAgent / codexAgent cleanly", async () => {
  const core = await loadCore();
  assert.equal(core.isDriverEnabled("claudeAgent", { driverScope: "claude" }), true);
  assert.equal(core.isDriverEnabled("claude-code", { driverScope: "claude" }), true);
  assert.equal(core.isDriverEnabled("codexAgent", { driverScope: "claude" }), false);
  assert.equal(core.isDriverEnabled("codexAgent", { driverScope: "custom", enabledDrivers: ["codex"] }), true);
  assert.equal(core.isDriverEnabled("antigravity", { driverScope: "all" }), true);
});

test("CommonMark §4.5 code fence rule: single-line multi-backtick spans do not swallow prose or block Enter", async () => {
  const core = await loadCore();

  assert.equal(core.hasUnclosedCodeFence("请解释 ```foo``` 的作用"), false);
  assert.equal(core.hasUnclosedCodeFence('```json {"a": 1} ```'), false);
  assert.equal(core.hasUnclosedCodeFence("```ts\nconst x = 1;"), true);

  const reply = '```json``` inline marker line.\n\nThis following English paragraph must still be translated.';
  const blocks = core.splitBlocks(reply);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].isCode, false);
  assert.equal(blocks[1].isCode, false);
  assert.equal(core.shouldTranslateReply(reply, core.DEFAULT_SETTINGS), true);
});
