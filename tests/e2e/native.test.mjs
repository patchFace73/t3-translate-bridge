// Exercise the distributed CLI outside the checkout, with a disposable host and loopback provider.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { json } from "node:stream/consumers";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readAsarEntryBuffer, rewriteAsar } from "../../scripts/patch-t3code.mjs";

const run = promisify(execFile);
const desktop = "apps/desktop/dist-electron/";
const native = "t3-translate-bridge/";
const originals = {
  "boot.cjs": 'require("./main.cjs");\n',
  "preload.cjs": 'require("electron").contextBridge.exposeInMainWorld("desktopBridge", {});\n',
  "main.cjs": '// Existing tray patch\nrequire("electron").app.emit("ready");\n',
};

async function createHost(dir, asar) {
  // Empty ASAR pickle, followed by the host entries under their official paths.
  const empty = path.join(dir, "empty.asar");
  const prefix = Buffer.alloc(16);
  [4, 20, 16, 12].forEach((value, i) => prefix.writeUInt32LE(value, 4 * i));
  await fs.writeFile(empty, Buffer.concat([prefix, Buffer.from('{"files":{}}')]));
  const upsert = { "package.json": JSON.stringify({ name: "t3code", main: desktop + "boot.cjs" }) };
  for (const [name, source] of Object.entries(originals)) upsert[desktop + name] = source;
  await rewriteAsar(empty, asar, { upsert });
}

test("portable CLI → installed preload and IPC → translation → cold cache → uninstall", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "t3tb portable "));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const kit = path.join(dir, "kit");
  await fs.cp(new URL("../../dist/t3-translate-bridge-native/", import.meta.url), kit, { recursive: true });
  const asar = path.join(dir, "app.asar");
  await createHost(dir, asar);
  const serverAsar = path.join(dir, "server.asar");
  const serverBytes = Buffer.from("untouched host server");
  await fs.writeFile(serverAsar, serverBytes);
  const entry = (name) => readAsarEntryBuffer(asar, desktop + name);
  async function cli(command) {
    const args = ["kit/patch-t3code.mjs", command, "--asar", asar];
    const { stdout } = await run(process.execPath, args, { cwd: dir });
    return JSON.parse(stdout);
  }

  assert.equal((await cli("status")).installed, false);
  assert.equal((await cli("install")).status, "installed");
  assert.equal((await cli("status")).installed, true);
  assert.deepEqual(entry("main.cjs"), Buffer.from(originals["main.cjs"]));
  assert.deepEqual(await fs.readFile(serverAsar), serverBytes);

  // Node lacks Electron's ASAR loader. Extract exactly the installed files for both cold starts.
  await fs.mkdir(path.join(dir, native));
  for (const name of Object.keys(originals)) await fs.writeFile(path.join(dir, name), entry(name));
  const assets = ["main-hook.cjs", "server.cjs", "renderer-bundle.js"];
  for (const name of assets) {
    const bytes = entry(native + name);
    assert.deepEqual(bytes, await fs.readFile(new URL("../../dist/native/" + name, import.meta.url)));
    await fs.writeFile(path.join(dir, native, name), bytes);
  }
  await fs.mkdir(path.join(dir, "node_modules"));
  await fs.writeFile(path.join(dir, "node_modules/electron.js"), "module.exports = global.electron;\n");
  await fs.writeFile(path.join(dir, "models.yml"), "providers: {}\n");

  const requests = [];
  const key = randomUUID();
  const provider = createServer(async (req, res) => {
    const body = await json(req);
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
    const content = body.response_format?.type === "json_object"
      ? JSON.stringify({ blocks: ["登录问题已修复。", "运行 `npm test` 验证。"] })
      : "Fix login in [[T3_REF_0]].";
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => provider.close());
  const url = `http://127.0.0.1:${provider.address().port}/v1`;
  const host = fileURLToPath(new URL("./host.cjs", import.meta.url));
  for (const phase of ["configure", "reload"]) {
    await run(process.execPath, [host, phase, url], {
      cwd: dir,
      env: { ...process.env, OMP_AGENT_DIR: dir, T3TB_FIXTURE_KEY: key },
      timeout: 15000,
    });
    assert.equal(requests.length, 2, phase);
    const store = path.join(dir, "userData", "t3-translate-bridge");
    const config = JSON.parse(await fs.readFile(path.join(store, "providers.json"), "utf8"));
    assert.equal(config.providers[0].apiKey, key);
    const cachePath = path.join(store, "translation-cache.json");
    if (process.platform !== "win32") {
      assert.equal((await fs.stat(store)).mode & 0o777, 0o700);
      assert.equal((await fs.stat(cachePath)).mode & 0o777, 0o600);
      assert.equal((await fs.stat(path.join(store, "providers.json"))).mode & 0o777, 0o600);
    }
    const raw = await fs.readFile(cachePath, "utf8");
    assert.equal(raw.includes(key), false);
    const cache = JSON.parse(raw);
    assert.equal(Object.keys(cache.replies).length, 1);
    assert.ok(Object.values(cache.prompts).some((p) => p.value === "请修复 @src/login.ts 的登录问题。"));
  }
  for (const { method, url, auth, body } of requests) {
    assert.equal(method, "POST");
    assert.equal(url, "/v1/chat/completions");
    assert.equal(auth, `Bearer ${key}`);
    assert.equal(body.model, "local-model");
  }
  const [prompt, reply] = requests.map(({ body }) => body.messages);
  assert.match(prompt[0].content, /English/);
  assert.equal(prompt[1].content, "请修复 [[T3_REF_0]] 的登录问题。");
  assert.match(reply[0].content, /Simplified Chinese/);
  assert.deepEqual(JSON.parse(reply[1].content), ["I fixed the login issue.", "Run `npm test` to verify."]);

  assert.equal((await cli("uninstall")).status, "uninstalled");
  assert.equal((await cli("status")).installed, false);
  for (const [name, source] of Object.entries(originals)) {
    assert.equal(entry(name).toString().trim(), source.trim());
  }
  assert.deepEqual(entry("main.cjs"), Buffer.from(originals["main.cjs"]));
  assert.deepEqual(await fs.readFile(serverAsar), serverBytes);
  for (const name of assets) assert.equal(entry(native + name), null);
});
