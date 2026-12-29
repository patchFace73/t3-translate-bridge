import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { loadOmpCatalog, parseDotEnv, parseSimpleYaml, resolveProviderApiKey } from "../src/omp.mjs";

test("parseSimpleYaml parses OMP models.yml and config.yml accurately", () => {
  const yaml = `
providers:
  vulture:
    baseUrl: https://api.vulturesfortress.me/v1
    api: openai-completions
    auth: apiKey
    apiKey: VULTURE_API_KEY
    models:
      - id: deepseek-v4.1-flash
        name: DeepSeek V4.1 Flash
        contextWindow: 1000000
        maxTokens: 128000
        input: [text, image]
        reasoning: true
        thinking:
          mode: effort
          efforts: [low, high, max]
      - id: glm-5.3-flash
        name: GLM-5.3-Flash
        reasoning: false
`;
  const parsed = parseSimpleYaml(yaml);
  assert.equal(parsed.providers.vulture.baseUrl, "https://api.vulturesfortress.me/v1");
  assert.equal(parsed.providers.vulture.api, "openai-completions");
  assert.equal(parsed.providers.vulture.apiKey, "VULTURE_API_KEY");
  assert.equal(parsed.providers.vulture.models.length, 2);
  assert.equal(parsed.providers.vulture.models[0].id, "deepseek-v4.1-flash");
  assert.deepEqual(parsed.providers.vulture.models[0].input, ["text", "image"]);
  assert.equal(parsed.providers.vulture.models[0].thinking.mode, "effort");
  assert.deepEqual(parsed.providers.vulture.models[0].thinking.efforts, ["low", "high", "max"]);
  assert.equal(parsed.providers.vulture.models[1].reasoning, false);
});

test("parseSimpleYaml handles 4-space indented lists and multiline block scalars (| / >)", () => {
  const yaml = `
customPrompt: |
  Line one of prompt
  Line two of prompt
summary: >
  Folded line one
  Folded line two
providers:
  fourspace:
    baseUrl: https://api.four.example.com/v1
    api: openai-completions
    apiKey: FOUR_KEY
    models:
      -   id: fast-model
          name: Fast Model 4-Space
          reasoning: true
      -   id: backup-model
          name: Backup Model
`;
  const parsed = parseSimpleYaml(yaml);
  assert.equal(parsed.customPrompt, "Line one of prompt\nLine two of prompt");
  assert.equal(parsed.summary, "Folded line one Folded line two");
  assert.equal(parsed.providers.fourspace.models.length, 2);
  assert.equal(parsed.providers.fourspace.models[0].id, "fast-model");
  assert.equal(parsed.providers.fourspace.models[0].name, "Fast Model 4-Space");
  assert.equal(parsed.providers.fourspace.models[0].reasoning, true);
  assert.equal(parsed.providers.fourspace.models[1].id, "backup-model");
  assert.equal(parsed.providers.fourspace.models[1].name, "Backup Model");
});

test("Pass-2 #7 & #10 regressions: blank lines preserved in | / > scalars and explicitDir respected strictly", async () => {
  const yaml = `
literalDoc: |
  Paragraph one.

  Paragraph two.
foldedDoc: >
  Line A
  Line B

  Paragraph C
`;
  const parsed = parseSimpleYaml(yaml);
  assert.equal(parsed.literalDoc, "Paragraph one.\n\nParagraph two.");
  assert.equal(parsed.foldedDoc, "Line A Line B\n\nParagraph C");

  const missingDir = path.join(os.tmpdir(), `t3tb-nonexistent-${Date.now()}`);
  const catalog = await loadOmpCatalog({ explicitDir: missingDir, env: {} });
  assert.equal(catalog.agentDir, missingDir);
  assert.equal(catalog.source, "custom");
  assert.equal(catalog.providers.length, 0);
  assert.ok(catalog.warnings.some((w) => w.includes("models.yml not found")));
});

test("parseDotEnv and resolveProviderApiKey handle env var names, $VAR, literal keys, and auth:none", () => {
  const dotEnv = parseDotEnv(`
# comment
VULTURE_API_KEY="sk-test-vulture-123"
export OTHER_KEY='sk-other-456'
`);
  assert.equal(dotEnv.VULTURE_API_KEY, "sk-test-vulture-123");
  assert.equal(dotEnv.OTHER_KEY, "sk-other-456");

  const r1 = resolveProviderApiKey({ apiKey: "VULTURE_API_KEY", auth: "apiKey" }, dotEnv, {});
  assert.equal(r1.hasApiKey, true);
  assert.equal(r1.apiKey, "sk-test-vulture-123");
  assert.match(r1.source, /omp:\.env/);

  const r2 = resolveProviderApiKey({ apiKey: "${OTHER_KEY}", auth: "apiKey" }, dotEnv, {});
  assert.equal(r2.hasApiKey, true);
  assert.equal(r2.apiKey, "sk-other-456");

  const r3 = resolveProviderApiKey({ apiKey: "sk-direct-literal", auth: "apiKey" }, {}, {});
  assert.equal(r3.hasApiKey, true);
  assert.equal(r3.apiKey, "sk-direct-literal");

  const r4 = resolveProviderApiKey({ auth: "none", baseUrl: "http://127.0.0.1:11434/v1" }, {}, {});
  assert.equal(r4.hasApiKey, true);
  assert.equal(r4.source, "auth:none");

  const r5 = resolveProviderApiKey({ apiKey: "MISSING_KEY", auth: "apiKey" }, {}, {});
  assert.equal(r5.hasApiKey, false);
  assert.equal(r5.missingEnv, "MISSING_KEY");
});

test("loadOmpCatalog loads providers, picks smol role default, and strips apiKey from public output", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "t3tb-omp-test-"));
  try {
    await fs.writeFile(path.join(tmpDir, ".env"), "TEST_PROVIDER_KEY=secret-value-xyz\n", "utf8");
    await fs.writeFile(
      path.join(tmpDir, "config.yml"),
      `modelRoles:\n  default: demo/big-model:high\n  smol: demo/fast-flash:low\n`,
      "utf8",
    );
    await fs.writeFile(
      path.join(tmpDir, "models.yml"),
      `providers:
  demo:
    baseUrl: https://api.example.com/v1
    api: openai-completions
    auth: apiKey
    apiKey: TEST_PROVIDER_KEY
    headers:
      X-Private: private-header-value
    models:
      - id: big-model
        name: Big Model
      - id: fast-flash
        name: Fast Flash
        reasoning: true
`,
      "utf8",
    );

    const catalog = await loadOmpCatalog({ explicitDir: tmpDir, env: {} });
    assert.equal(catalog.providers.length, 1);
    assert.equal(catalog.providers[0].id, "demo");
    assert.equal(catalog.providers[0].hasApiKey, true);
    assert.equal("apiKey" in catalog.providers[0], false);
    assert.equal(catalog.internalProviders[0].apiKey, "secret-value-xyz");
    assert.equal(catalog.internalProviders[0].headers["X-Private"], "private-header-value");
    assert.equal("headers" in catalog.providers[0], false);
    assert.doesNotMatch(JSON.stringify(catalog.providers), /secret-value-xyz|private-header-value/);
    assert.deepEqual(catalog.defaultSelection, {
      providerId: "demo",
      modelId: "fast-flash",
      reason: "omp:smol",
    });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("loadOmpCatalog can read real local ~/.omp/agent if present without leaking secrets", async () => {
  const localOmpDir = path.join(os.homedir(), ".omp", "agent");
  try {
    await fs.access(path.join(localOmpDir, "models.yml"));
  } catch {
    return; // Skip if machine has no ~/.omp/agent/models.yml
  }
  const catalog = await loadOmpCatalog();
  assert.ok(catalog.providers.length >= 1, "Expected at least one local OMP provider");
  for (const p of catalog.providers) {
    assert.equal("apiKey" in p, false, "Public provider must never expose apiKey");
    assert.equal("headers" in p, false);
    assert.ok(Array.isArray(p.models));
  }
  assert.ok(catalog.defaultSelection.providerId, "Expected a default OMP provider selection");
  assert.ok(catalog.defaultSelection.modelId, "Expected a default OMP model selection");
});

test("Pass-4 regressions: resolveOmpAgentDir expands ~ and parseSimpleYaml parses unquoted YAML flow objects", async (t) => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "t3tb-omp-tilde-"));
  try {
    const ompSub = path.join(tmpHome, ".omp", "agent");
    await fs.mkdir(ompSub, { recursive: true });
    await fs.writeFile(
      path.join(ompSub, "models.yml"),
      `providers:
  flowdemo:
    baseUrl: https://api.flow.example.com/v1
    auth: none
    models:
      - id: flow-model
        reasoning: true
        thinking: { mode: effort, efforts: [low, high] }
`,
      "utf8",
    );

    const yamlParsed = parseSimpleYaml(`thinking: { mode: effort, efforts: [low, high] }`);
    assert.deepEqual(yamlParsed.thinking, { mode: "effort", efforts: ["low", "high"] });

    // Bind ~ to the fixture, even on a machine with an existing OMP configuration.
    t.mock.method(os, "homedir", () => tmpHome);
    const expanded = await loadOmpCatalog({ explicitDir: "~/.omp/agent", env: {} });
    assert.equal(expanded.agentDir, path.join(os.homedir(), ".omp", "agent"));
    assert.equal(expanded.agentDir, ompSub);
    assert.deepEqual(expanded.warnings, []);
    assert.equal(expanded.providers[0].id, "flowdemo");
    const [model] = expanded.providers[0].models;
    assert.equal(model.id, "flow-model");
    assert.equal(model.thinkingMode, "effort");
    assert.deepEqual(model.thinkingEfforts, ["low", "high"]);
  } finally {
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});
