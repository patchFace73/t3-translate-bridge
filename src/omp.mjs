// OMP (oh-my-pi) provider discovery & YAML/.env parser.
// Zero external dependencies; designed to be inlined into single-file server.mjs.

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

function unquoteYamlScalar(raw) {
  const s = raw.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    const quote = s[0];
    const inner = s.slice(1, -1);
    if (quote === "'") return inner.replace(/''/g, "'");
    return inner
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
  return s;
}

function stripYamlComment(line) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inDouble) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseFlowObject(raw) {
  const inner = raw.slice(1, -1).trim();
  if (!inner) return {};
  const parts = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === "[") bracketDepth += 1;
      else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
      else if (ch === "{") braceDepth += 1;
      else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
      else if (ch === "," && bracketDepth === 0 && braceDepth === 0) {
        parts.push(cur);
        cur = "";
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim() !== "") parts.push(cur);
  const obj = {};
  for (const part of parts) {
    const kv = splitKeyValue(part.trim());
    if (!kv) return null;
    obj[kv.key] = parseYamlScalar(kv.val);
  }
  return obj;
}

function parseYamlScalar(raw) {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "null" || trimmed === "~") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    const items = [];
    let cur = "";
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (ch === "'" && !inDouble) inSingle = !inSingle;
      else if (ch === '"' && !inSingle) inDouble = !inDouble;
      if (ch === "," && !inSingle && !inDouble) {
        items.push(parseYamlScalar(cur));
        cur = "";
      } else {
        cur += ch;
      }
    }
    if (cur.trim() !== "") items.push(parseYamlScalar(cur));
    return items;
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return parseFlowObject(trimmed) ?? unquoteYamlScalar(trimmed);
    }
  }
  return unquoteYamlScalar(trimmed);
}

function splitKeyValue(content) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === ":" && !inSingle && !inDouble) {
      const next = content[i + 1];
      if (next === undefined || next === " " || next === "\t") {
        const key = unquoteYamlScalar(content.slice(0, i));
        const val = content.slice(i + 1).trim();
        return { key, val };
      }
    }
  }
  return null;
}

/**
 * Lightweight zero-dependency YAML subset parser tailored for OMP's models.yml & config.yml.
 * Supports nested mappings, lists of scalars/objects (any indentation width), inline arrays,
 * multiline block scalars (| / >), quoted strings, booleans, and numbers.
 */
export function parseSimpleYaml(text) {
  const rawLines = String(text ?? "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
  const lines = [];
  for (const rawLine of rawLines) {
    if (!rawLine.trim()) {
      lines.push({ indent: 0, text: "", isBlank: true });
      continue;
    }
    const cleaned = stripYamlComment(rawLine).replace(/\s+$/, "");
    if (!cleaned.trim()) continue; // Comment-only line
    const indent = cleaned.match(/^ */)[0].length;
    lines.push({ indent, text: cleaned.slice(indent), isBlank: false });
  }

  let pos = 0;

  function skipBlanks() {
    while (pos < lines.length && lines[pos].isBlank) pos += 1;
  }

  function isBlockScalarHeader(val) {
    return /^[|>][+-]?\d*$/.test(val);
  }

  function consumeBlockScalar(parentIndent, header) {
    const folded = header.startsWith(">");
    const collected = [];
    let blockIndent = null;
    while (pos < lines.length) {
      const l = lines[pos];
      if (l.isBlank) {
        collected.push("");
        pos += 1;
        continue;
      }
      if (l.indent <= parentIndent) break;
      if (blockIndent === null) blockIndent = l.indent;
      const relIndent = Math.max(0, l.indent - blockIndent);
      collected.push(" ".repeat(relIndent) + l.text);
      pos += 1;
    }
    while (collected.length > 0 && collected[collected.length - 1] === "") {
      collected.pop();
    }
    if (!folded) return collected.join("\n");
    // Folded scalar (>): single newlines become spaces, blank lines become paragraph breaks
    const out = [];
    for (let i = 0; i < collected.length; i += 1) {
      if (collected[i] === "") {
        out.push("\n\n");
      } else {
        if (out.length > 0 && out[out.length - 1] !== "\n\n") out.push(" ");
        out.push(collected[i]);
      }
    }
    return out.join("");
  }

  function parseValue(val, parentIndent) {
    if (val === "") {
      skipBlanks();
      return pos < lines.length && lines[pos].indent > parentIndent ? parseBlock(lines[pos].indent) : null;
    }
    if (isBlockScalarHeader(val)) {
      return consumeBlockScalar(parentIndent, val);
    }
    return parseYamlScalar(val);
  }

  function parseBlock(minIndent) {
    skipBlanks();
    if (pos >= lines.length || lines[pos].indent < minIndent) return null;
    if (lines[pos].text.startsWith("- ") || lines[pos].text === "-") {
      return parseList(lines[pos].indent);
    }
    return parseMap(lines[pos].indent);
  }

  function parseList(listIndent) {
    const out = [];
    while (true) {
      skipBlanks();
      if (pos >= lines.length || lines[pos].indent !== listIndent) break;
      const line = lines[pos];
      if (!(line.text === "-" || line.text.startsWith("- "))) break;
      const dashSpaces = line.text === "-" ? 1 : line.text.match(/^-\s+/)[0].length;
      const rest = line.text.slice(dashSpaces).trim();
      pos += 1;
      if (!rest) {
        skipBlanks();
        out.push(pos < lines.length && lines[pos].indent > listIndent ? parseBlock(lines[pos].indent) : null);
        continue;
      }
      const kv = splitKeyValue(rest);
      if (kv) {
        const obj = {};
        const keyIndent = listIndent + dashSpaces;
        obj[kv.key] = parseValue(kv.val, keyIndent);
        skipBlanks();
        const expectedSubIndent =
          pos < lines.length && lines[pos].indent > listIndent ? lines[pos].indent : keyIndent;
        while (true) {
          skipBlanks();
          if (pos >= lines.length || lines[pos].indent !== expectedSubIndent || lines[pos].indent <= listIndent) break;
          const subLine = lines[pos];
          if (subLine.text === "-" || subLine.text.startsWith("- ")) break;
          const subKv = splitKeyValue(subLine.text);
          if (!subKv) break;
          pos += 1;
          obj[subKv.key] = parseValue(subKv.val, subLine.indent);
        }
        out.push(obj);
      } else {
        out.push(parseYamlScalar(rest));
      }
    }
    return out;
  }

  function parseMap(mapIndent) {
    const out = {};
    while (true) {
      skipBlanks();
      if (pos >= lines.length || lines[pos].indent !== mapIndent) break;
      const line = lines[pos];
      if (line.text.startsWith("- ") || line.text === "-") break;
      const kv = splitKeyValue(line.text);
      if (!kv) {
        pos += 1;
        continue;
      }
      pos += 1;
      out[kv.key] = parseValue(kv.val, mapIndent);
    }
    return out;
  }

  const root = parseBlock(0);
  return root && typeof root === "object" ? root : {};
}

export function parseDotEnv(text) {
  const env = {};
  for (const rawLine of String(text ?? "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const stripped = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eq = stripped.indexOf("=");
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = stripped.slice(eq + 1).trim();
    if (
      val.length >= 2 &&
      ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
    ) {
      val = unquoteYamlScalar(val);
    } else {
      const hashIdx = val.indexOf(" #");
      if (hashIdx >= 0) val = val.slice(0, hashIdx).trim();
    }
    env[key] = val;
  }
  return env;
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function execFileText(cmd, args, timeoutMs = 3000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
      if (err) return resolve("");
      resolve(String(stdout ?? "").trim());
    });
  });
}

let cachedWinWslAgentDir = null;

async function probeWindowsWslOmpDir(forceRefresh = false) {
  if (process.platform !== "win32") return null;
  if (!forceRefresh && cachedWinWslAgentDir) return cachedWinWslAgentDir;
  const wslWinPath = await execFileText(
    "wsl.exe",
    [
      "-e",
      "sh",
      "-c",
      'if [ -f "$HOME/.omp/agent/models.yml" ]; then wslpath -w "$HOME/.omp/agent"; fi',
    ],
    6000,
  );
  if (wslWinPath) {
    cachedWinWslAgentDir = wslWinPath;
    return cachedWinWslAgentDir;
  }
  return null;
}

function expandHomePath(p) {
  const trimmed = typeof p === "string" ? p.trim() : "";
  if (!trimmed) return "";
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export async function resolveOmpAgentDir({ explicitDir = "", env = process.env, forceRefresh = false } = {}) {
  const trimmedExplicit = expandHomePath(explicitDir);
  // When user explicitly specifies a custom OMP dir, respect it directly without probing WSL/home
  if (trimmedExplicit) {
    return { dir: trimmedExplicit, source: "custom" };
  }

  const candidates = [];
  if (env?.OMP_AGENT_DIR) {
    candidates.push({ dir: expandHomePath(env.OMP_AGENT_DIR), source: "env:OMP_AGENT_DIR" });
  }
  if (env?.PI_CODING_AGENT_DIR) {
    candidates.push({ dir: expandHomePath(env.PI_CODING_AGENT_DIR), source: "env:PI_CODING_AGENT_DIR" });
  }
  candidates.push({ dir: path.join(os.homedir(), ".omp", "agent"), source: "home" });

  for (const cand of candidates) {
    if (await fileExists(path.join(cand.dir, "models.yml"))) {
      return cand;
    }
  }

  // Fallback for Windows T3 Desktop reading WSL2 ~/.omp/agent
  const wslDir = await probeWindowsWslOmpDir(forceRefresh);
  if (wslDir && (await fileExists(path.join(wslDir, "models.yml")))) {
    return { dir: wslDir, source: "wsl" };
  }

  // Return first existing directory even if models.yml is absent
  for (const cand of candidates) {
    if (await fileExists(cand.dir)) {
      return cand;
    }
  }
  return candidates[candidates.length - 1];
}

export function resolveProviderApiKey(providerCfg, dotEnv = {}, procEnv = process.env) {
  const auth = String(providerCfg?.auth || "").trim().toLowerCase();
  const raw = typeof providerCfg?.apiKey === "string" ? providerCfg.apiKey.trim() : "";
  if (auth === "none") {
    return { apiKey: "", hasApiKey: true, source: "auth:none", missingEnv: null };
  }
  if (!raw) {
    const url = String(providerCfg?.baseUrl || "");
    if (/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(url)) {
      return { apiKey: "local", hasApiKey: true, source: "local-no-key", missingEnv: null };
    }
    return { apiKey: "", hasApiKey: false, source: "missing", missingEnv: null };
  }

  // Pattern 1: $VAR or ${VAR}
  const dollarMatch = raw.match(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/);
  if (dollarMatch) {
    const varName = dollarMatch[1];
    const fromDotEnv = dotEnv[varName];
    if (fromDotEnv) return { apiKey: fromDotEnv, hasApiKey: true, source: `omp:.env (${varName})`, missingEnv: null };
    const fromProc = procEnv?.[varName];
    if (fromProc) return { apiKey: fromProc, hasApiKey: true, source: `env (${varName})`, missingEnv: null };
    return { apiKey: "", hasApiKey: false, source: `missing env (${varName})`, missingEnv: varName };
  }

  // Pattern 2: Pure UPPER_SNAKE_CASE env var name (standard OMP models.yml format, e.g. VULTURE_API_KEY)
  if (/^[A-Z][A-Z0-9_]{2,}$/.test(raw)) {
    const fromDotEnv = dotEnv[raw];
    if (fromDotEnv) return { apiKey: fromDotEnv, hasApiKey: true, source: `omp:.env (${raw})`, missingEnv: null };
    const fromProc = procEnv?.[raw];
    if (fromProc) return { apiKey: fromProc, hasApiKey: true, source: `env (${raw})`, missingEnv: null };
    return { apiKey: "", hasApiKey: false, source: `missing env (${raw})`, missingEnv: raw };
  }

  // Pattern 3: Literal API key
  return { apiKey: raw, hasApiKey: true, source: "models.yml (literal)", missingEnv: null };
}

function parseRoleRef(rawRole) {
  if (typeof rawRole !== "string" || !rawRole.trim()) return null;
  // Format: "vulture/deepseek-v4.1-flash:max" or "vulture/deepseek-v4.1-flash"
  const trimmed = rawRole.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0) return null;
  const providerId = trimmed.slice(0, slash).trim();
  const rest = trimmed.slice(slash + 1).trim();
  const modelId = rest.split(":")[0].trim();
  if (!providerId || !modelId) return null;
  return { providerId, modelId };
}

function pickDefaultSelection(providers, configObj) {
  const byId = new Map(providers.map((p) => [p.id, p]));
  const roles = configObj?.modelRoles && typeof configObj.modelRoles === "object" ? configObj.modelRoles : {};

  // Priority 1: OMP modelRoles.smol (fast/cheap model ideal for translation!)
  for (const roleKey of ["smol", "default"]) {
    const ref = parseRoleRef(roles[roleKey]);
    if (!ref) continue;
    const prov = byId.get(ref.providerId);
    if (prov && prov.models.some((m) => m.id === ref.modelId)) {
      return { providerId: prov.id, modelId: ref.modelId, reason: `omp:${roleKey}` };
    }
  }

  // Priority 2: First provider with a flash/deepseek/fast model
  for (const prov of providers) {
    const fast = prov.models.find((m) => /deepseek|flash|mini|lite|fast/i.test(m.id));
    if (fast) return { providerId: prov.id, modelId: fast.id, reason: "heuristic-fast" };
  }

  // Priority 3: First available model
  for (const prov of providers) {
    if (prov.models.length > 0) {
      return { providerId: prov.id, modelId: prov.models[0].id, reason: "first-available" };
    }
  }
  return { providerId: "", modelId: "", reason: "none" };
}

/**
 * Load all OMP providers & models from models.yml + config.yml + .env.
 * Returns both internal records (with resolved apiKey for server calls) and sanitized metadata for UI.
 */
export async function loadOmpCatalog({ explicitDir = "", env = process.env, forceRefresh = false } = {}) {
  const warnings = [];
  const resolved = await resolveOmpAgentDir({ explicitDir, env, forceRefresh });
  const agentDir = resolved.dir;
  const modelsPath = path.join(agentDir, "models.yml");
  const configPath = path.join(agentDir, "config.yml");
  const dotEnvPath = path.join(agentDir, ".env");

  let dotEnv = {};
  try {
    dotEnv = parseDotEnv(await fs.readFile(dotEnvPath, "utf8"));
  } catch (err) {
    if (err?.code !== "ENOENT") warnings.push(`Failed to read .env: ${err.message}`);
  }

  let configObj = {};
  try {
    configObj = parseSimpleYaml(await fs.readFile(configPath, "utf8"));
  } catch (err) {
    if (err?.code !== "ENOENT") warnings.push(`Failed to read config.yml: ${err.message}`);
  }

  let modelsObj = null;
  try {
    modelsObj = parseSimpleYaml(await fs.readFile(modelsPath, "utf8"));
  } catch (err) {
    if (err?.code === "ENOENT") {
      warnings.push(`models.yml not found in ${agentDir}`);
    } else {
      warnings.push(`Failed to read models.yml: ${err.message}`);
    }
  }

  const rawProviders =
    modelsObj?.providers && typeof modelsObj.providers === "object" && !Array.isArray(modelsObj.providers)
      ? modelsObj.providers
      : {};

  const internalProviders = [];
  for (const [providerId, cfg] of Object.entries(rawProviders)) {
    if (!cfg || typeof cfg !== "object") continue;
    const baseUrl = typeof cfg.baseUrl === "string" ? cfg.baseUrl.trim().replace(/\/+$/, "") : "";
    if (!baseUrl) {
      warnings.push(`Provider "${providerId}" skipped: missing baseUrl`);
      continue;
    }
    const api = typeof cfg.api === "string" && cfg.api.trim() ? cfg.api.trim() : "openai-completions";
    const keyInfo = resolveProviderApiKey(cfg, dotEnv, env);
    const headers = cfg.headers && typeof cfg.headers === "object" && !Array.isArray(cfg.headers) ? cfg.headers : {};
    const rawModels = Array.isArray(cfg.models) ? cfg.models : [];
    const models = rawModels
      .filter((m) => m && typeof m === "object" && typeof m.id === "string" && m.id.trim())
      .map((m) => ({
        id: m.id.trim(),
        name: typeof m.name === "string" && m.name.trim() ? m.name.trim() : m.id.trim(),
        reasoning: m.reasoning === true,
        thinkingMode:
          m.thinking && typeof m.thinking === "object" && typeof m.thinking.mode === "string"
            ? m.thinking.mode
            : null,
        thinkingEfforts:
          m.thinking && typeof m.thinking === "object" && Array.isArray(m.thinking.efforts)
            ? m.thinking.efforts.filter((e) => typeof e === "string")
            : null,
        contextWindow: typeof m.contextWindow === "number" ? m.contextWindow : null,
        maxTokens: typeof m.maxTokens === "number" ? m.maxTokens : null,
      }));

    internalProviders.push({
      id: providerId,
      baseUrl,
      api,
      auth: typeof cfg.auth === "string" ? cfg.auth : "apiKey",
      apiKey: keyInfo.apiKey,
      hasApiKey: keyInfo.hasApiKey,
      apiKeySource: keyInfo.source,
      missingEnv: keyInfo.missingEnv,
      headers,
      models,
    });
  }

  const publicProviders = internalProviders.map(({ apiKey: _secret, headers: _headers, ...pub }) => pub);
  const defaultSelection = pickDefaultSelection(publicProviders, configObj);

  return {
    agentDir,
    source: resolved.source,
    providers: publicProviders,
    internalProviders,
    defaultSelection,
    warnings,
  };
}
