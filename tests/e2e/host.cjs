// Minimal Electron boundary for the installed CommonJS modules. Each invocation is a fresh process.
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");

const app = new EventEmitter();
const renderer = {};
const handlers = new Map();
const senderFrame = { url: "t3code://app/" };
const sender = Object.assign(new EventEmitter(), {
  mainFrame: senderFrame,
  getLastWebPreferences: () => ({ preload: path.resolve("preload.cjs") }),
  getType: () => "window",
  getURL: () => senderFrame.url,
  isDestroyed: () => false,
});
app.getPath = (name) => {
  assert.equal(name, "userData");
  return path.resolve("userData");
};
global.electron = {
  app,
  ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
  ipcRenderer: {
    invoke: async (name, payload) => {
      assert.equal(name, "t3tb:rpc");
      return structuredClone(await handlers.get(name)({ sender, senderFrame }, structuredClone(payload)));
    },
  },
  contextBridge: { exposeInMainWorld: (name, value) => { renderer[name] = value; } },
};

async function main() {
  const [, , phase, baseUrl] = process.argv;
  const cached = phase === "reload";
  const apiKey = process.env.T3TB_FIXTURE_KEY;
  const injections = [];
  sender.executeJavaScript = async (source) => injections.push(source);
  app.once("ready", () => {
    assert.ok(handlers.has("t3tb:rpc"));
    app.emit("web-contents-created", {}, sender);
  });
  require(path.resolve("boot.cjs"));
  require(path.resolve("preload.cjs"));
  assert.ok(renderer.desktopBridge);
  sender.emit("dom-ready");
  assert.deepEqual(injections, [fs.readFileSync("t3-translate-bridge/renderer-bundle.js", "utf8")]);
  const { call } = renderer.__t3tbBridge;
  if (!cached) {
    assert.deepEqual((await call("getProviders")).providers, []);
    const added = await call("upsertProvider", {
      id: "local", baseUrl, api: "openai-completions", apiKey, models: [{ id: "local-model" }],
    });
    assert.equal(added.ok, true);
    assert.equal(JSON.stringify(added).includes(apiKey), false);
  }
  const snapshot = await call("getProviders");
  assert.equal(snapshot.defaultSelection.providerId, "local");
  assert.ok(snapshot.providers[0].apiKeyMasked.endsWith(apiKey.slice(-4)));
  assert.equal(JSON.stringify(snapshot).includes(apiKey), false);
  assert.equal(snapshot.configPath, path.resolve("userData/t3-translate-bridge/providers.json"));
  if (process.platform !== "win32") assert.equal(fs.statSync(snapshot.configPath).mode & 0o777, 0o600);

  // On reload check the footnote before a prompt cache hit could recreate its expanded chip mapping.
  const lookup = async () => {
    const note = await call("lookupPrompt", { text: "Fix login in @src/login.ts." });
    assert.equal(note.original, "请修复 @src/login.ts 的登录问题。");
  };
  if (cached) await lookup();
  const prompt = await call("translatePrompt", {
    text: "请修复 [[T3_REF_0]] 的登录问题。",
    chipLabels: ["@src/login.ts"],
  });
  assert.equal(prompt.cached, cached);
  assert.equal(prompt.translated, "Fix login in [[T3_REF_0]].");
  if (!cached) await lookup();

  const reply = await call("translateReply", {
    text: "I fixed the login issue.\n\n```js\nlogin();\n```\n\nRun `npm test` to verify.",
  });
  assert.equal(reply.cached, cached);
  assert.deepEqual(reply.translation.blocks, ["登录问题已修复。", "运行 `npm test` 验证。"]);
  app.emit("before-quit");
}

// An unresolved RPC alone cannot keep a Node process alive.
process.exitCode = 1;
main().then(() => { process.exitCode = 0; }, console.error);
