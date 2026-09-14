"use strict";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const {
  stripCatalog,
  loadBuiltin,
  fetchCatalogOrBuiltIn,
  readDiskCache,
  writeDiskCache,
  catalogProviderModels,
  catalogProviderType,
  importCatalogProvider,
  fetchProviderRemoteModels,
  inferEffortsFromId,
  normalizeModelLookupId,
  extractRemoteModelMeta,
} = require("../src/catalog");

const SAMPLE_CATALOG = {
  kimi: {
    id: "kimi",
    name: "Kimi (Moonshot)",
    api: "https://api.moonshot.ai/v1",
    type: "kimi",
    models: {
      "kimi-k3": {
        id: "kimi-k3",
        limit: { context: 1048576 },
        tool_call: true,
        reasoning: true,
        reasoning_options: [
          { type: "effort", values: ["none", "low", "medium", "high"] },
          { type: "toggle" },
        ],
        modalities: { input: ["text"] },
      },
      "kimi-k3-always": {
        id: "kimi-k3-always",
        limit: { context: 1048576 },
        tool_call: true,
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["low", "high"] }],
        modalities: { input: ["text"] },
      },
      "some-embedding": {
        id: "some-embedding",
        limit: { context: 8192 },
        modalities: { output: ["text"] },
      },
      "deprecated-old": {
        id: "deprecated-old",
        status: "deprecated",
        modalities: { output: ["text"] },
      },
      "vision-only": {
        id: "vision-only",
        modalities: { output: ["image"] },
      },
    },
  },
  unknown: {
    id: "unknown",
    name: "Unknown vendor",
    api: "https://unknown.example/v1",
    models: {
      "model-1": { id: "model-1", limit: { context: 32768 }, tool_call: true },
    },
  },
};

describe("catalog", () => {
  let tmp;

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kcd-cat-"));
  });
  after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("loads the bundled snapshot with valid providers", () => {
    const builtin = loadBuiltin();
    assert.equal(builtin.source, "builtin");
    assert.ok(
      builtin.providers.length >= 100,
      "full models.dev mirror ships as the bundled snapshot"
    );
    const moonshot = builtin.providers.find((p) => p.id === "moonshotai");
    assert.ok(moonshot.models["kimi-k2.5"], "moonshotai kimi alias model present");
  });

  it("strips catalog to the field whitelist", () => {
    const stripped = stripCatalog(SAMPLE_CATALOG);
    const kimi = stripped.find((p) => p.id === "kimi");
    assert.deepEqual(Object.keys(kimi).sort(), ["api", "id", "models", "name", "type"]);
    const m = kimi.models["kimi-k3"];
    assert.deepEqual(Object.keys(m).sort(), [
      "id",
      "limit",
      "modalities",
      "reasoning",
      "reasoning_options",
      "tool_call",
    ]);
  });

  it("normalizes usable chat models with capabilities", () => {
    const stripped = stripCatalog(SAMPLE_CATALOG);
    const models = catalogProviderModels(stripped.find((p) => p.id === "kimi"));
    const ids = models.map((m) => m.id);
    assert.ok(ids.includes("kimi-k3"));
    assert.ok(!ids.includes("some-embedding"), "embedding models excluded");
    assert.ok(!ids.includes("deprecated-old"), "deprecated models excluded");
    assert.ok(!ids.includes("vision-only"), "non-text-output models excluded");
    const k3 = models.find((m) => m.id === "kimi-k3");
    assert.equal(k3.context, 1048576);
    assert.deepEqual(k3.capabilities, ["thinking", "tool_use"]);
    // reasoning_options -> efforts: "none" is the disable tier, never a level.
    assert.deepEqual(k3.supportEfforts, ["low", "medium", "high"]);
    assert.equal(k3.offEffort, "none");
    assert.equal(k3.alwaysThinking, undefined, "toggle present => not always-on");

    // effort list without a disable tier and no toggle => always-on model.
    const k3a = models.find((m) => m.id === "kimi-k3-always");
    assert.deepEqual(k3a.supportEfforts, ["low", "high"]);
    assert.equal(k3a.offEffort, undefined);
    assert.equal(k3a.alwaysThinking, true);
  });

  it("resolves wire type explicitly or guesses openai", () => {
    const stripped = stripCatalog(SAMPLE_CATALOG);
    const kimi = stripped.find((p) => p.id === "kimi");
    assert.deepEqual(catalogProviderType(kimi), { type: "kimi", guessed: false });
    const unknown = stripped.find((p) => p.id === "unknown");
    assert.deepEqual(catalogProviderType(unknown), { type: "openai", guessed: true });
  });

  it("imports a provider + all model aliases in one atomic write", () => {
    const result = importCatalogProvider(tmp, {
      providerId: "moonshotai",
      apiKey: "sk-abc",
      baseUrl: "",
      defaultModel: "kimi-k2.5",
    });
    assert.equal(result.type, "openai", "mirror provider without type is guessed");
    assert.equal(result.modelsImported >= 6, true);

    const fs2 = require("fs");
    const text = fs2.readFileSync(path.join(tmp, "config.toml"), "utf8");
    assert.ok(text.includes('type = "openai"'));
    assert.ok(text.includes('api_key = "sk-abc"'));
    assert.ok(text.includes('[models."moonshotai/kimi-k3"]'));
    assert.ok(text.includes("max_context_size = 1048576"));

    const { loadConfig } = require("../src/config-store");
    const doc = loadConfig(tmp);
    assert.equal(doc.default_model, "moonshotai/kimi-k2.5");
    assert.equal(doc.default_provider, "moonshotai");
    const m = doc.models["moonshotai/kimi-k2.5"];
    assert.equal(m.provider, "moonshotai", "alias uses the required provider field");
    assert.equal(m.model, "kimi-k2.5");
    assert.equal(m.max_context_size, 262144);
    // Catalog metadata (capabilities etc.) is written so kimi-code's schema
    // accepts the entry — same as applyCatalogProvider.
    assert.deepEqual(m.capabilities, [
      "image_in",
      "video_in",
      "thinking",
      "tool_use",
    ]);
    // Effort metadata from the snapshot's reasoning_options is persisted so
    // kimi-code exposes thinking tiers instead of a bare on/off toggle.
    const k3 = doc.models["moonshotai/kimi-k3"];
    assert.ok(k3.support_efforts.includes("high"), "effort tiers written");
    assert.equal(k3.default_effort, "high", "kimi-code default effort persisted");
  });

  it("rejects import of an unknown provider", () => {
    assert.throws(
      () => importCatalogProvider(tmp, { providerId: "ghost" }),
      (e) => e.code === "not_found"
    );
  });

  it("rejects provider ids with slashes or control characters", () => {
    assert.throws(
      () => importCatalogProvider(tmp, { providerId: "a/b" }),
      (e) => e.code === "invalid_id"
    );
    assert.throws(
      () => importCatalogProvider(tmp, { providerId: "tab\tid" }),
      (e) => e.code === "invalid_id"
    );
  });

  it("falls back to the persisted snapshot when the network fails", async () => {
    const cacheFile = path.join(tmp, "catalog-cache.json");
    const providers = stripCatalog(SAMPLE_CATALOG);
    writeDiskCache(cacheFile, providers, 1700000000000);

    const data = await fetchCatalogOrBuiltIn({
      force: true,
      cacheFile,
      url: "https://127.0.0.1:1/api.json", // always fails fast
    });
    assert.equal(data.source, "cached");
    assert.equal(data.fetchedAt, 1700000000000);
    const ids = data.providers.map((p) => p.id).sort();
    assert.deepEqual(ids, ["kimi", "unknown"]);
  });

  it("falls back to the bundled snapshot when cache is missing", async () => {
    const data = await fetchCatalogOrBuiltIn({
      force: true,
      cacheFile: path.join(tmp, "missing-cache.json"),
      url: "https://127.0.0.1:1/api.json",
    });
    assert.equal(data.source, "builtin");
    assert.ok(
      data.providers.length >= 100,
      "full mirror snapshot served when no cache exists"
    );
  });

  it("ignores a corrupt persisted snapshot", () => {
    const cacheFile = path.join(tmp, "corrupt-cache.json");
    fs.writeFileSync(cacheFile, "{not json", "utf8");
    assert.equal(readDiskCache(cacheFile), null);

    fs.writeFileSync(cacheFile, JSON.stringify({ fetchedAt: "nope" }), "utf8");
    assert.equal(readDiskCache(cacheFile), null);
  });

  it("reads Tauri-written caches with snake_case fetched_at", () => {
    const cacheFile = path.join(tmp, "tauri-cache.json");
    fs.writeFileSync(
      cacheFile,
      JSON.stringify({ fetched_at: 1700000000000, providers: [] }),
      "utf8"
    );
    const disk = readDiskCache(cacheFile);
    assert.equal(disk.fetchedAt, 1700000000000);
    assert.deepEqual(disk.providers, []);
  });

  it("fetches provider remote models with catalog enrichment", async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "kimi-k3" }, { id: "never-heard-of-it" }] }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const home = path.join(tmp, "remote-home");
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(
      path.join(home, "config.toml"),
      `[providers.demo]
type = "openai"
base_url = "https://api.demo/v1"
api_key = "sk-test"
`,
      "utf8"
    );
    try {
      const result = await fetchProviderRemoteModels(home, "demo", {
        url: `http://127.0.0.1:${port}/models`,
      });
      assert.equal(result.provider, "demo");
      assert.equal(result.count, 2);
      const known = result.models.find((m) => m.id === "kimi-k3");
      assert.ok(known, "catalog-known id present");
      assert.equal(known.configured, false);
      assert.ok(known.context > 0, "catalog metadata merged into remote entry");
      assert.deepEqual(known.supportEfforts, ["low", "high", "max"]);
      const unknown = result.models.find((m) => m.id === "never-heard-of-it");
      assert.equal(unknown.context, undefined, "unknown id stays bare");
    } finally {
      server.close();
    }
  });

  it("rejects remote model fetch without api_key or provider", async () => {
    const home = path.join(tmp, "remote-bare");
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, "config.toml"), `[providers.bare]\ntype = "openai"\n`, "utf8");
    await assert.rejects(
      () => fetchProviderRemoteModels(home, "bare"),
      (e) => e.code === "invalid_value"
    );
    await assert.rejects(
      () => fetchProviderRemoteModels(home, "ghost"),
      (e) => e.code === "not_found"
    );
  });

  it("imports dotted provider ids like wafer.ai from the catalog", () => {
    const home = path.join(tmp, "dotted-home");
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, "config.toml"), "", "utf8");
    const result = importCatalogProvider(home, { providerId: "wafer.ai", apiKey: "sk-x" });
    assert.equal(result.providerId, "wafer.ai");
    assert.ok(result.modelsImported > 0, "dotted catalog id imports its models");
    const { loadConfig } = require("../src/config-store");
    const doc = loadConfig(home);
    assert.ok(doc.providers["wafer.ai"], "provider key stored with the dot");
    assert.equal(doc.models["wafer.ai/Kimi-K2.6"].provider, "wafer.ai");
  });

  it("accepts spaces in provider ids but still rejects slashes", () => {
    const home = path.join(tmp, "spaceid-home");
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, "config.toml"), "", "utf8");
    // kimi-code allows spaces ("Little Jochen"); so must we.
    const saved = require("../src/config-store").saveProvider(home, {
      id: "Little Jochen",
      type: "openai",
      baseUrl: "https://cpa.example.cn/v1",
    });
    assert.ok(saved.providers.some((p) => p.id === "Little Jochen"));
    assert.throws(
      () => importCatalogProvider(home, { providerId: "a/b" }),
      (e) => e.code === "invalid_id"
    );
    assert.throws(
      () => importCatalogProvider(home, { providerId: "line\nbreak" }),
      (e) => e.code === "invalid_id"
    );
  });

  it("infers efforts from reasoning-looking model ids", () => {
    for (const id of ["kimi-k2-thinking", "deepseek-r1", "o3-mini", "claude-4-reasoner"]) {
      const inferred = inferEffortsFromId(id);
      assert.deepEqual(inferred?.supportEfforts, ["low", "medium", "high"], id);
      assert.equal(inferred?.inferred, true, id);
    }
    // Plain chat models must not be misclassified.
    for (const id of ["gpt-4o", "grok-4", "plain-chat", "my-custom"]) {
      assert.equal(inferEffortsFromId(id), null, id);
    }
    assert.equal(normalizeModelLookupId("vendor/model:free"), "vendor/model");
    assert.equal(normalizeModelLookupId("gemini-3-pro-latest"), "gemini-3-pro");
  });

  it("enriches fetched models via fuzzy ids and name inference", async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            { id: "kimi-k2.5:free" }, // catalog variant → fuzzy hit
            { id: "my-reasoning-model" }, // unknown but reasoning-looking → inferred
            { id: "plain-chat" }, // unknown, no efforts
          ],
        })
      );
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const home = path.join(tmp, "fuzzy-home");
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(
      path.join(home, "config.toml"),
      `[providers.demo]\ntype = "openai"\nbase_url = "https://x/v1"\napi_key = "k"\n`,
      "utf8"
    );
    try {
      const result = await fetchProviderRemoteModels(home, "demo", {
        url: `http://127.0.0.1:${server.address().port}/models`,
      });
      const variant = result.models.find((m) => m.id === "kimi-k2.5:free");
      assert.ok(variant.capabilities.includes("thinking"), "fuzzy id picked up catalog caps");
      assert.equal(variant.inferred, undefined, "catalog hit is not marked inferred");
      const guessed = result.models.find((m) => m.id === "my-reasoning-model");
      assert.deepEqual(guessed.supportEfforts, ["low", "medium", "high"]);
      assert.equal(guessed.defaultEffort, "high", "kimi-code default persisted");
      assert.equal(guessed.inferred, true);
      assert.ok(guessed.capabilities.includes("thinking"), "inferred caps merged in");
      const plain = result.models.find((m) => m.id === "plain-chat");
      assert.equal(plain.supportEfforts, undefined);
      assert.equal(plain.defaultEffort, undefined);
    } finally {
      server.close();
    }
  });

  it("parses openrouter-style metadata from the provider response", () => {
    const meta = extractRemoteModelMeta({
      id: "DeepSeek-V4.1-Flash",
      name: "DeepSeek V4 Flash",
      context_length: 1048576,
      architecture: { input_modalities: ["text", "image"] },
      supported_parameters: ["temperature", "tools", "reasoning_effort"],
      top_provider: { max_completion_tokens: 131072 },
    });
    assert.equal(meta.displayName, "DeepSeek V4 Flash");
    assert.equal(meta.context, 1048576);
    assert.equal(meta.maxOutputSize, 131072);
    assert.ok(meta.capabilities.includes("image_in"));
    assert.ok(meta.capabilities.includes("thinking"), "reasoning_effort implies thinking");
    assert.ok(meta.capabilities.includes("tool_use"));

    // A bare OpenAI shape carries no metadata beyond the id.
    const bare = extractRemoteModelMeta({ id: "x", object: "model", owned_by: "y" });
    assert.equal(bare.context, undefined);
    assert.equal(bare.displayName, undefined);
    assert.deepEqual(bare.capabilities, ["tool_use"], "chat default matches the catalog");

    // supported_parameters without "tools" means no tool_use claim.
    const noTools = extractRemoteModelMeta({ id: "x", supported_parameters: ["temperature"] });
    assert.deepEqual(noTools.capabilities, undefined);
  });

  it("falls back to provider-declared context and marks version matches approximate", async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            // Version-stripped catalog hit (deepseek-v4-flash family).
            { id: "deepseek-flash" },
            // Catalog miss, but the provider itself declares rich metadata.
            {
              id: "brand-new-unknown",
              name: "Brand New",
              context_length: 262144,
              architecture: { input_modalities: ["text", "image"] },
              supported_parameters: ["temperature", "tools"],
            },
          ],
        })
      );
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const home = path.join(tmp, "approx-home");
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(
      path.join(home, "config.toml"),
      `[providers.demo]\ntype = "openai"\nbase_url = "https://x/v1"\napi_key = "k"\n`,
      "utf8"
    );
    try {
      const result = await fetchProviderRemoteModels(home, "demo", {
        url: `http://127.0.0.1:${server.address().port}/models`,
      });
      const stripped = result.models.find((m) => m.id === "deepseek-flash");
      assert.equal(stripped.approx, true, "version-stripped match is flagged");
      assert.ok(stripped.context > 0, "family metadata provides a context");
      assert.ok(stripped.supportEfforts.length > 0, "family metadata provides tiers");

      const declared = result.models.find((m) => m.id === "brand-new-unknown");
      assert.equal(declared.context, 262144, "provider-declared context used");
      assert.equal(declared.displayName, "Brand New");
      assert.ok(declared.capabilities.includes("image_in"));
      assert.ok(declared.capabilities.includes("tool_use"));
      assert.equal(declared.approx, undefined, "no catalog hit at all is not approximate");
      assert.equal(declared.supportEfforts, undefined, "non-reasoning id gets no tiers");
    } finally {
      server.close();
    }
  });
});
