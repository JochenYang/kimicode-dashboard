"use strict";

const fs = require("fs");
const http = require("http");
const https = require("https");
const os = require("os");
const path = require("path");
const { loadConfig, saveConfig, ConfigError } = require("./config-store");

/**
 * models.dev-style provider catalog (https://models.dev/api.json).
 *
 * Runtime flow mirrors kimi-code's fetchCatalogOrBuiltIn: try the live
 * catalog first, fall back to a persisted full snapshot, then to the bundled
 * snapshot (src/data/builtin-catalog.json) when the network is unavailable.
 * All three are stripped to the same field whitelist kimi-code uses, so
 * import behaves identically on any source.
 */

/**
 * models.dev official data via the gh-proxy.org mirror of the JochenYang fork
 * (GitHub raw content, full snapshot, reasoning_options kept). The fork tracks
 * models.dev closely; the bundled snapshot is the offline fallback.
 */
const DEFAULT_CATALOG_URL =
  "https://gh-proxy.org/https://github.com/JochenYang/models.dev/blob/main/api.json";
const BUILTIN_PATH = path.join(__dirname, "data", "builtin-catalog.json");
/** Persisted full snapshot written after each successful remote fetch. */
const DEFAULT_CACHE_FILE = path.join(
  os.homedir(),
  ".kimicode-dashboard",
  "catalog-cache.json"
);

const KEEP_PROVIDER = ["id", "name", "api", "env", "npm", "type", "models"];
const KEEP_MODEL = [
  "id",
  "name",
  "family",
  "limit",
  "tool_call",
  "reasoning",
  "reasoning_options",
  "interleaved",
  "modalities",
  "dynamically_loaded_tools",
  "status",
];

const PROVIDER_TYPES = [
  "kimi",
  "anthropic",
  "openai",
  "openai_responses",
  "google-genai",
  "vertexai",
];

/** Official endpoints used when a provider has no stored base_url. */
const DEFAULT_PROVIDER_BASE_URLS = {
  openai: "https://api.openai.com/v1",
  openai_responses: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
  kimi: "https://api.moonshot.ai/v1",
};

let cache = { at: 0, data: null };

function stripEntry(entry, keep) {
  const out = {};
  for (const k of keep) {
    if (entry && entry[k] !== undefined) out[k] = entry[k];
  }
  return out;
}

/** Reduce a full models.dev/api.json document to the field whitelist. */
function stripCatalog(raw) {
  const providers = [];
  if (!raw || typeof raw !== "object") return providers;
  for (const [id, p] of Object.entries(raw)) {
    if (!p || typeof p !== "object") continue;
    const entry = stripEntry(p, KEEP_PROVIDER);
    entry.id = entry.id || id;
    if (p.models && typeof p.models === "object") {
      entry.models = {};
      for (const [mid, m] of Object.entries(p.models)) {
        if (!m || typeof m !== "object") continue;
        const model = stripEntry(m, KEEP_MODEL);
        model.id = model.id || mid;
        entry.models[mid] = model;
      }
    }
    providers.push(entry);
  }
  return providers;
}

function loadBuiltin() {
  let text;
  try {
    text = fs.readFileSync(BUILTIN_PATH, "utf8");
  } catch (err) {
    throw new ConfigError("catalog_missing", `Builtin catalog missing: ${err.message}`);
  }
  const raw = JSON.parse(text);
  // Strip-format snapshot ({ fetchedAt, providers }) — same shape as the
  // persisted cache, so the full models.dev mirror can ship as the bundled
  // fallback. Legacy raw-document snapshots still go through stripCatalog.
  if (raw && typeof raw === "object" && Array.isArray(raw.providers)) {
    return { source: "builtin", fetchedAt: null, providers: raw.providers };
  }
  return { source: "builtin", fetchedAt: null, providers: stripCatalog(raw) };
}

function httpGetJson(url, { timeoutMs = 15000, userAgent = "kimicode-dashboard/1.6.6", headers } = {}) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith("http://") ? http : https;
    const req = client.get(
      url,
      { headers: { "user-agent": userAgent, ...(headers || {}) } },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`http ${res.statusCode}`));
          return;
        }
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error("request timeout")));
    req.on("error", reject);
  });
}

/**
 * Persisted snapshot of the last successful remote fetch:
 * `{ fetchedAt: number, providers: stripped[] }`. Read/write failures are
 * silent — a broken cache must never break the catalog path. Accepts the
 * Tauri-written `fetched_at` spelling for cross-shell cache sharing.
 */
function readDiskCache(cacheFile) {
  if (!cacheFile) return null;
  let raw;
  try {
    raw = fs.readFileSync(cacheFile, "utf8");
  } catch {
    return null;
  }
  try {
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object" || !Array.isArray(data.providers)) {
      return null;
    }
    const fetchedAt =
      typeof data.fetchedAt === "number"
        ? data.fetchedAt
        : typeof data.fetched_at === "number"
          ? data.fetched_at
          : null;
    if (fetchedAt === null) return null;
    return { fetchedAt, providers: data.providers };
  } catch {
    return null;
  }
}

function writeDiskCache(cacheFile, providers, fetchedAt) {
  if (!cacheFile) return;
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(
      cacheFile,
      JSON.stringify({ fetchedAt, providers }, null, 2),
      "utf8"
    );
  } catch {
    // Non-fatal: the in-memory cache still serves this request.
  }
}

/**
 * Fetch the live catalog, falling back to the persisted snapshot, then the
 * bundled snapshot. Returns { source: 'remote'|'cached'|'builtin', fetchedAt,
 * providers }. `cacheFile`/`url` are injectable for tests.
 */
async function fetchCatalogOrBuiltIn({
  force = false,
  cacheFile = DEFAULT_CACHE_FILE,
  url = DEFAULT_CATALOG_URL,
} = {}) {
  const cacheTtl = 60_000;
  if (!force && cache.data && Date.now() - cache.at < cacheTtl) {
    return cache.data;
  }
  try {
    const raw = await httpGetJson(url);
    const providers = stripCatalog(raw);
    writeDiskCache(cacheFile, providers, Date.now());
    const data = { source: "remote", fetchedAt: Date.now(), providers };
    cache = { at: Date.now(), data };
    return data;
  } catch {
    const disk = readDiskCache(cacheFile);
    if (disk) {
      const data = { source: "cached", fetchedAt: disk.fetchedAt, providers: disk.providers };
      cache = { at: Date.now(), data };
      return data;
    }
    const data = loadBuiltin();
    cache = { at: Date.now(), data };
    return data;
  }
}

// ---------------------------------------------------------------------------
// Normalization for UI + import
// ---------------------------------------------------------------------------

function isChatModel(m) {
  if (!m || typeof m !== "object") return false;
  const out = m.modalities && m.modalities.output;
  if (Array.isArray(out) && out.length > 0 && !out.includes("text")) return false;
  const id = String(m.id || "").toLowerCase();
  if (id.includes("embedding") || /(?:^|[-_/])embed(?:$|[-_/])/.test(id)) return false;
  const status = String(m.status || "").toLowerCase();
  if (status === "deprecated" || status === "alpha") return false;
  return true;
}

/**
 * Mirrors kosong's catalogThinkingOptions: reads `reasoning_options` into
 * selectable effort levels, the wire-level "off" value, and the always-on
 * flag. `'none'` is the disable tier and becomes `offEffort`, never a level.
 */
function catalogThinkingOptions(reasoningOptions) {
  if (!Array.isArray(reasoningOptions)) {
    return { efforts: undefined, offEffort: undefined, hasToggle: false, alwaysThinking: undefined };
  }
  let efforts;
  let offEffort;
  let hasToggle = false;
  for (const option of reasoningOptions) {
    if (option && option.type === "toggle") {
      hasToggle = true;
      continue;
    }
    if (!option || option.type !== "effort" || !Array.isArray(option.values)) continue;
    const hasNullTier = option.values.some((v) => v === null);
    const levels = option.values.filter((v) => typeof v === "string" && v.length > 0);
    const off = levels.find((v) => v.toLowerCase() === "none");
    if (off !== undefined) offEffort = off;
    else if (hasNullTier) offEffort = "none";
    const selectable = levels.filter((v) => v.toLowerCase() !== "none");
    if (selectable.length > 0) efforts = selectable;
  }
  const alwaysThinking =
    efforts !== undefined && offEffort === undefined && !hasToggle ? true : undefined;
  return { efforts, offEffort, hasToggle, alwaysThinking };
}

function catalogReasoningKey(interleaved) {
  if (typeof interleaved !== "object" || interleaved === null) return undefined;
  const field = interleaved.field && interleaved.field.trim();
  return field && field.length > 0 ? field : undefined;
}

/**
 * Normalize one catalog model (mirrors kosong's catalogModelToCapability).
 * Returns undefined for invalid entries. `capabilities` follows the official
 * wire order: image_in, video_in, audio_in, thinking, tool_use.
 */
function normalizeCatalogModel(m) {
  if (!m || typeof m.id !== "string" || m.id.length === 0) return undefined;
  const context = m.limit && m.limit.context;
  if (typeof context !== "number" || !Number.isInteger(context) || context <= 0) return undefined;
  if (!isChatModel(m)) return undefined;
  const inputs = Array.isArray(m.modalities && m.modalities.input) ? m.modalities.input : [];
  const output = m.limit && m.limit.output;
  const thinking = catalogThinkingOptions(m.reasoning_options);
  const input = m.limit && m.limit.input;
  const maxInputTokens =
    typeof input === "number" && Number.isInteger(input) && input > 0
      ? Math.min(input, context)
      : undefined;
  const caps = [];
  if (inputs.includes("image")) caps.push("image_in");
  if (inputs.includes("video")) caps.push("video_in");
  if (inputs.includes("audio")) caps.push("audio_in");
  if (Boolean(m.reasoning) || thinking.efforts !== undefined || thinking.hasToggle) {
    caps.push("thinking");
  }
  if (m.tool_call !== false) caps.push("tool_use");
  if (m.dynamically_loaded_tools === true) caps.push("dynamically_loaded_tools");
  return {
    id: m.id,
    name: typeof m.name === "string" && m.name.length > 0 ? m.name : undefined,
    context,
    maxInputSize: maxInputTokens,
    maxOutputSize: typeof output === "number" && output > 0 ? output : undefined,
    reasoningKey: catalogReasoningKey(m.interleaved),
    supportEfforts: thinking.efforts,
    offEffort: thinking.offEffort,
    alwaysThinking: thinking.alwaysThinking,
    capabilities: caps.length > 0 ? caps : undefined,
  };
}

/**
 * Usable chat models for a catalog provider, normalized for display/import.
 * Returns [{ id, name, context, maxInputSize, maxOutputSize, capabilities,
 * supportEfforts, offEffort, alwaysThinking, reasoningKey }].
 */
function catalogProviderModels(providerEntry) {
  if (!providerEntry || !providerEntry.models || typeof providerEntry.models !== "object") {
    return [];
  }
  const out = [];
  for (const m of Object.values(providerEntry.models)) {
    const model = normalizeCatalogModel(m);
    if (model) out.push(model);
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

/**
 * Resolve the wire type for a catalog provider: explicit type when it is one
 * of the supported protocols, otherwise OpenAI-compatible (guessed).
 */
function catalogProviderType(providerEntry) {
  const declared = providerEntry && providerEntry.type;
  if (declared && PROVIDER_TYPES.includes(declared)) {
    return { type: declared, guessed: false };
  }
  return { type: "openai", guessed: true };
}

function normalizeUrl(v) {
  if (v === undefined || v === null || String(v).trim() === "") return undefined;
  const url = String(v).trim();
  return /^https?:\/\//i.test(url) ? url : undefined;
}

/**
 * Import a catalog provider into config.toml in one atomic write:
 * creates [providers.<id>] and the `<id>/<modelId>` aliases for every usable
 * model, then points default_model at the chosen model if provided. Model
 * metadata (context, output limit, capabilities, efforts) comes from the
 * catalog so the user does not hand-write it — same as kimi-code's
 * applyCatalogProvider.
 */
function importCatalogProvider(home, { providerId, apiKey, baseUrl, defaultModel }) {
  const key = normalizeProviderKey(providerId);
  const catalog = cache.data || loadBuiltin();
  const providerEntry = catalog.providers.find((p) => p.id === key);
  if (!providerEntry) {
    throw new ConfigError("not_found", `Provider "${key}" is not in the catalog`);
  }
  const { type, guessed } = catalogProviderType(providerEntry);
  const models = catalogProviderModels(providerEntry);
  if (models.length === 0) {
    throw new ConfigError("no_models", `No usable chat models for "${key}"`);
  }

  const doc = loadConfig(home);
  if (!doc.providers || typeof doc.providers !== "object") doc.providers = {};
  const entry = doc.providers[key] && typeof doc.providers[key] === "object"
    ? doc.providers[key]
    : {};
  doc.providers[key] = entry;
  entry.type = type;
  const apiKeyVal = String(apiKey || "").trim();
  if (apiKeyVal !== "") entry.api_key = apiKeyVal;
  const url = normalizeUrl(baseUrl) || normalizeUrl(providerEntry.api);
  if (url) entry.base_url = url;
  else delete entry.base_url;

  if (!doc.models || typeof doc.models !== "object") doc.models = {};
  for (const m of models) {
    const alias = `${key}/${m.id}`;
    const modelEntry = doc.models[alias] && typeof doc.models[alias] === "object"
      ? doc.models[alias]
      : {};
    // Official [models] alias shape — `provider` + `max_context_size` are
    // required by kimi-code's schema (entries failing them get dropped).
    modelEntry.provider = key;
    delete modelEntry.provider_id;
    modelEntry.model = m.id;
    if (m.name && m.name !== m.id) modelEntry.display_name = m.name;
    modelEntry.max_context_size = m.context;
    if (m.maxInputSize) modelEntry.max_input_size = m.maxInputSize;
    if (m.maxOutputSize) modelEntry.max_output_size = m.maxOutputSize;
    if (m.reasoningKey) modelEntry.reasoning_key = m.reasoningKey;
    if (m.supportEfforts) modelEntry.support_efforts = [...m.supportEfforts];
    if (m.offEffort) modelEntry.off_effort = m.offEffort;
    // kimi-code defaults the effort to "high" when the model supports it
    // (modelAuth.ts); persist it so the config is explicit and self-contained.
    if (
      m.supportEfforts &&
      m.supportEfforts.includes("high") &&
      modelEntry.default_effort === undefined
    ) {
      modelEntry.default_effort = "high";
    }
    if (m.capabilities) {
      modelEntry.capabilities =
        m.alwaysThinking === true
          ? m.capabilities.map((c) => (c === "thinking" ? "always_thinking" : c))
          : [...m.capabilities];
    }
    doc.models[alias] = modelEntry;
  }
  const defaultAlias =
    defaultModel && defaultModel !== "" ? `${key}/${String(defaultModel).trim()}` : undefined;
  if (defaultAlias && doc.models[defaultAlias]) {
    doc.default_model = defaultAlias;
  }
  if (typeof doc.default_provider !== "string") doc.default_provider = key;

  saveConfig(home, doc);
  return {
    providerId: key,
    type,
    guessed,
    modelsImported: models.length,
    defaultModel: doc.default_model || null,
  };
}

let modelIndexCache = { providers: null, map: null };

/** Normalize a model id for fuzzy catalog lookup (variant suffixes stripped). */
function normalizeModelLookupId(id) {
  return String(id)
    .toLowerCase()
    .replace(/:(free|nitro|extended|beta|preview)$/i, "")
    .replace(/-(latest|preview)$/i, "");
}

/**
 * Second fuzzy layer: drop an inline version token so `deepseek-flash` finds
 * `deepseek-v4-flash` (and `DeepSeek-V4.1-Flash` finds either).
 */
function stripVersionToken(id) {
  return String(id).replace(/(?:^|-)v\d+(?:\.\d+)?(?=-|$)/g, "");
}

/**
 * Extract metadata from the provider's own /models response. OpenRouter-style
 * gateways answer with far more than ids (context_length, architecture,
 * supported_parameters, top_provider) — use it so fetched entries are
 * config-ready even when the catalog has no entry for the id.
 */
function extractRemoteModelMeta(item) {
  if (!item || typeof item !== "object") return {};
  const num = (v) =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : undefined;
  const strings = (v) =>
    Array.isArray(v) ? v.filter((s) => typeof s === "string" && s !== "") : undefined;

  const arch = item.architecture && typeof item.architecture === "object" ? item.architecture : {};
  const top = item.top_provider && typeof item.top_provider === "object" ? item.top_provider : {};
  const context =
    num(item.context_length) ?? num(item.context_window) ?? num(item.max_context_length) ?? num(item.context);
  const maxOutput =
    num(item.max_output_tokens) ??
    num(item.max_completion_tokens) ??
    num(top.max_completion_tokens);
  const inputs =
    strings(arch.input_modalities) ??
    strings(item.input_modalities) ??
    (item.modalities && typeof item.modalities === "object" ? strings(item.modalities.input) : undefined);
  const params = (strings(item.supported_parameters) || []).map((s) => s.toLowerCase());

  const caps = [];
  if (inputs) {
    if (inputs.includes("image")) caps.push("image_in");
    if (inputs.includes("video")) caps.push("video_in");
    if (inputs.includes("audio")) caps.push("audio_in");
  }
  if (item.reasoning === true || params.some((p) => p.startsWith("reasoning") || p === "include_reasoning")) {
    caps.push("thinking");
  }
  // `supported_parameters` is authoritative when present and non-empty;
  // otherwise assume tool_use like the catalog does for chat models.
  if (item.tool_call !== false && (params.length === 0 || params.includes("tools"))) {
    caps.push("tool_use");
  }

  const name =
    typeof item.name === "string" && item.name !== ""
      ? item.name
      : typeof item.display_name === "string" && item.display_name !== ""
        ? item.display_name
        : undefined;

  return {
    displayName: name,
    context,
    maxOutputSize: maxOutput,
    capabilities: caps.length > 0 ? caps : undefined,
  };
}

/**
 * Conservative fallback when the catalog has no entry: reasoning-looking ids
 * get the same tier set kimi-code assumes for budget thinking
 * (low/medium/high), so the fetched model is config-ready. Flagged `inferred`
 * so the UI can mark it as a guess.
 */
const REASONING_ID_PATTERNS = [
  /(?:^|[-_.:/])thinking(?:$|[-_.:/])/i,
  /(?:^|[-_.:/])reasoning(?:$|[-_.:/])/i,
  /(?:^|[-_.:/])r1(?:$|[-_.:/])/i,
  /deepseek-r\d/i,
  /(?:^|[-_.:/])o[134](?:$|[-_.:/])/i,
  /qwen.*think/i,
  /(?:^|[-_.:/])reasoner(?:$|[-_.:/])/i,
];

function inferEffortsFromId(id) {
  const s = String(id);
  if (!REASONING_ID_PATTERNS.some((re) => re.test(s))) return null;
  return {
    capabilities: ["thinking", "tool_use"],
    supportEfforts: ["low", "medium", "high"],
    inferred: true,
  };
}

/**
 * Model-id → normalized catalog metadata across all providers (for
 * enrichment). `exact` is the raw-id map; `fuzzy` maps the variant-stripped,
 * lowercased id so `:free` / `-latest` suffixes still find their base model.
 */
function catalogModelIndex() {
  const data = cache.data || loadBuiltin();
  const providers = Array.isArray(data.providers) ? data.providers : [];
  if (modelIndexCache.providers === providers && modelIndexCache.index) {
    return modelIndexCache.index;
  }
  const exact = new Map();
  const fuzzy = new Map();
  const byVersion = new Map();
  for (const p of providers) {
    if (!p || !p.models || typeof p.models !== "object") continue;
    for (const m of Object.values(p.models)) {
      const norm = normalizeCatalogModel(m);
      if (!norm) continue;
      if (!exact.has(norm.id)) exact.set(norm.id, norm);
      const key = normalizeModelLookupId(norm.id);
      if (!fuzzy.has(key)) fuzzy.set(key, norm);
      const versionless = stripVersionToken(key);
      if (!byVersion.has(versionless)) byVersion.set(versionless, norm);
    }
  }
  const index = { exact, fuzzy, byVersion };
  modelIndexCache = { providers, index };
  return index;
}

/**
 * Resolve catalog metadata for a model id: exact → variant-stripped →
 * version-stripped. `fuzzy` marks the latter two so the UI stays honest.
 */
function lookupCatalogMeta(index, id) {
  const hit = index.exact.get(id);
  if (hit) return { meta: hit, fuzzy: false };
  const key = normalizeModelLookupId(id);
  const variant = index.fuzzy.get(key);
  if (variant) return { meta: variant, fuzzy: true };
  const loose = index.byVersion.get(stripVersionToken(key));
  if (loose) return { meta: loose, fuzzy: true };
  return { meta: undefined, fuzzy: false };
}

/**
 * Fetch a provider's live model list from its own API and enrich each entry
 * with catalog metadata (context/capabilities/efforts) when the id is known —
 * so "fetch models" yields entries that are config-ready, not bare ids.
 * OpenAI-compatible wires use GET {base}/models with a bearer token;
 * Anthropic uses GET {base}/v1/models with x-api-key.
 */
async function fetchProviderRemoteModels(home, rawProviderId, { timeoutMs = 15000, url: overrideUrl } = {}) {
  const providerId = normalizeProviderKey(rawProviderId);
  const doc = loadConfig(home);
  const provider =
    doc.providers && typeof doc.providers === "object" ? doc.providers[providerId] : undefined;
  if (!provider || typeof provider !== "object") {
    throw new ConfigError("not_found", `Provider "${providerId}" is not configured`);
  }
  const type = typeof provider.type === "string" && provider.type !== "" ? provider.type : "openai";
  const baseUrl = normalizeUrl(provider.base_url) || DEFAULT_PROVIDER_BASE_URLS[type];
  if (!baseUrl) {
    throw new ConfigError(
      "invalid_value",
      `Provider "${providerId}" needs a base_url to list models for type "${type}"`
    );
  }
  const apiKey = typeof provider.api_key === "string" ? provider.api_key.trim() : "";
  if (apiKey === "") {
    throw new ConfigError("invalid_value", `Provider "${providerId}" has no api_key to authenticate with`);
  }

  const root = baseUrl.replace(/\/+$/, "");
  let endpoint;
  let headers;
  if (type === "anthropic") {
    endpoint = `${root}/v1/models`;
    headers = { "x-api-key": apiKey, "anthropic-version": "2023-06-01" };
  } else if (type === "openai" || type === "openai_responses" || type === "kimi") {
    endpoint = `${root}/models`;
    headers = { authorization: `Bearer ${apiKey}` };
  } else {
    throw new ConfigError("invalid_value", `Provider type "${type}" does not expose a model list`);
  }
  if (overrideUrl) endpoint = overrideUrl;

  let payload;
  try {
    payload = await httpGetJson(endpoint, { timeoutMs, headers });
  } catch (err) {
    throw new ConfigError("upstream_failed", `Model list request failed: ${err.message}`);
  }
  const rawList = payload && Array.isArray(payload.data) ? payload.data : [];
  const index = catalogModelIndex();
  const configured = new Set(
    doc.models && typeof doc.models === "object" ? Object.keys(doc.models) : []
  );
  const models = [];
  const seen = new Set();
  for (const item of rawList) {
    const id = item && typeof item.id === "string" ? item.id.trim() : "";
    if (id === "" || seen.has(id)) continue;
    seen.add(id);
    const { meta, fuzzy } = lookupCatalogMeta(index, id);
    const remote = extractRemoteModelMeta(item);
    const inferred = meta ? null : inferEffortsFromId(id);
    const efforts = meta ? meta.supportEfforts : inferred?.supportEfforts;
    // Catalog wins where it has data (checked community values); the provider's
    // own response fills gaps (real context_length, declared modalities); the
    // name-inference adds a "thinking" claim when nothing else knew the model.
    const capabilities = (() => {
      const merged = [
        ...(meta?.capabilities || []),
        ...(remote.capabilities || []),
        ...(inferred?.capabilities || []),
      ];
      const unique = [...new Set(merged)];
      return unique.length > 0 ? unique : undefined;
    })();
    models.push({
      id,
      alias: `${providerId}/${id}`,
      configured: configured.has(`${providerId}/${id}`),
      displayName: (meta && meta.name) || remote.displayName,
      context: (meta && meta.context) || remote.context,
      maxInputSize: meta ? meta.maxInputSize : undefined,
      maxOutputSize: (meta && meta.maxOutputSize) || remote.maxOutputSize,
      capabilities,
      reasoningKey: meta ? meta.reasoningKey : undefined,
      supportEfforts: efforts,
      offEffort: meta ? meta.offEffort : undefined,
      // Same rule kimi-code applies at resolve time: default to "high" when
      // the tier set supports it, so the saved config is self-contained.
      defaultEffort: efforts && efforts.includes("high") ? "high" : undefined,
      inferred: inferred ? true : undefined,
      approx: fuzzy ? true : undefined,
    });
  }
  models.sort((a, b) => a.id.localeCompare(b.id));
  return { provider: providerId, type, base_url: baseUrl, count: models.length, models };
}

function normalizeProviderKey(id) {
  const cleaned = String(id).trim();
  if (!cleaned) {
    throw new ConfigError("invalid_id", "Provider id must not be empty");
  }
  // Keep in sync with config-store's normalizeId: kimi-code allows any id
  // (spaces, dots, CJK); only slashes and control characters are rejected.
  if (/[\u0000-\u001f\u007f/\\]/.test(cleaned)) {
    throw new ConfigError("invalid_id", "Provider id must not contain slashes or control characters");
  }
  return cleaned;
}

module.exports = {
  DEFAULT_CATALOG_URL,
  BUILTIN_PATH,
  DEFAULT_CACHE_FILE,
  readDiskCache,
  writeDiskCache,
  stripCatalog,
  loadBuiltin,
  fetchCatalogOrBuiltIn,
  catalogProviderModels,
  catalogProviderType,
  importCatalogProvider,
  fetchProviderRemoteModels,
  inferEffortsFromId,
  normalizeModelLookupId,
  stripVersionToken,
  extractRemoteModelMeta,
};
