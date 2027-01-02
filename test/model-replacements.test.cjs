const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

function loadSource(relativePath, imports = {}) {
  const filename = path.resolve(__dirname, "../src", relativePath);
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
  });
  const module = { exports: {} };
  new Function("require", "module", "exports", "console", outputText)(
    (id) => imports[id],
    module,
    module.exports,
    { log() {}, warn() {} },
  );
  return module.exports;
}

function harness(settings) {
  const registry = loadSource("ai/modelRegistry.js");
  const store = new Map(Object.entries(settings));
  const writes = [];
  const helpers = loadSource("utils/modelConfigHelpers.js", {
    "..": {
      extensionStorage: {
        get: (key) => store.get(key) ?? null,
        set: async (key, value) => {
          writes.push(key);
          store.set(key, value);
        },
      },
    },
    "../ai/modelRegistry": registry,
    "../ai/modelsInfo": {},
    "../ai/modelUpdates": {},
  });
  return { registry, store, writes, ...helpers };
}

test("an old id is enough to resolve the old id and display name", () => {
  const { getModelByIdentifier } = loadSource("ai/modelRegistry.js");
  for (const [old, name] of [
    ["claude-sonnet-5-5", "Claude Sonnet 5.6"],
    ["Claude Sonnet 5.5", "Claude Sonnet 5.6"],
    ["Claude Haiku 4.5", "Claude Haiku 5.5"],
    ["claude-haiku-4-5-20251001", "Claude Haiku 5.5"],
    ["GPT 6.1 Sol", "GPT 6.2 Sol"],
    ["DeepSeek-V4 Flash", "DeepSeek-V4 Flash 1214"],
    ["GPT Image 2.5 Sunburst", "GPT Image 2.6 Sunburst"],
    ["gemini-3.1-flash-image-preview", "Nano Banana 3"],
    ["Nano Banana 2", "Nano Banana 3"],
    ["gemini-3-pro-image-preview", "Nano Banana Pro"],
    // still in the registry: untouched
    ["Nano Banana 2 Lite", "Nano Banana 2 Lite"],
    ["Nano Banana", "Nano Banana"],
    ["claude-opus-4-6", "Claude Opus 4.6"],
  ])
    assert.equal(getModelByIdentifier(old)?.name, name, old);
  for (const id of ["openRouter/anthropic/claude-sonnet-5.5", "unknown", "", null])
    assert.equal(getModelByIdentifier(id), null);
});

test("registry: a replaced model has one target and is not a selectable id", () => {
  const { MODEL_REGISTRY } = loadSource("ai/modelRegistry.js");
  const models = Object.values(MODEL_REGISTRY);
  const replaced = models.flatMap((m) => m.replaces || []);
  assert.equal(new Set(replaced).size, replaced.length);
  for (const id of replaced) assert.ok(!models.some((m) => m.id === id), id);
});

test("all saved settings move to the new models, once", async () => {
  const h = harness({
    defaultModel: "Claude Sonnet 5.5",
    defaultImageModel: "gpt-image-1-mini",
    councilConfig: JSON.stringify({
      generatorModel: "Claude Opus 5.5",
      evaluatorModels: ["GPT 6.1 Sol", "Gemini Helium"],
      debateParticipants: [{ modelId: "Claude Sonnet 5.5", role: {} }],
    }),
    modelConfig: {
      version: 2,
      defaultModel: "Claude Sonnet 5.5",
      defaultImageModel: "GPT Image 2.5 Flare",
      defaultWebSearchModel: "Claude Opus 5.5",
      favoriteModels: ["Claude Sonnet 5.5", "o3", "Claude Sonnet 5.6"],
      hiddenModels: ["GPT Image 1 mini"],
      modelOrder: { Anthropic: ["Claude Sonnet 5.5", "Claude Opus 4.6"] },
      modelOptions: { "claude-sonnet-5-5": { thinkingDefault: false } },
    },
  });
  assert.deepEqual(await h.migrateReplacedModels(), {
    defaultModel: "Claude Sonnet 5.6",
    defaultImageModel: "gpt-image-2.6-flare",
  });
  assert.equal(h.store.get("defaultModel"), "Claude Sonnet 5.6");
  assert.equal(h.store.get("defaultImageModel"), "gpt-image-2.6-flare");
  assert.deepEqual(h.store.get("modelConfig"), {
    version: 2,
    defaultModel: "Claude Sonnet 5.6",
    // display name: what ModelConfigDialog looks for
    defaultImageModel: "GPT Image 2.6 Flare",
    defaultWebSearchModel: "Claude Opus 5.6",
    favoriteModels: ["Claude Sonnet 5.6", "o3"],
    hiddenModels: ["GPT Image 1 mini"],
    modelOrder: { Anthropic: ["Claude Sonnet 5.6", "Claude Opus 4.6"] },
    modelOptions: { "claude-sonnet-5-6": { thinkingDefault: false } },
  });
  assert.deepEqual(JSON.parse(h.store.get("councilConfig")), {
    generatorModel: "Claude Opus 5.6",
    evaluatorModels: ["GPT 6.2 Sol", "Gemini Helium"],
    debateParticipants: [{ modelId: "Claude Sonnet 5.6", role: {} }],
  });
  h.writes.length = 0;
  assert.deepEqual(await h.migrateReplacedModels(), {});
  assert.deepEqual(h.writes, []);
});

test("current models, custom models and empty settings are left alone", async () => {
  const custom = harness({
    defaultModel: "claude-sonnet-5-5",
    defaultImageModel: "gemini-3-pro-image",
    modelConfig: {
      version: 2,
      defaultImageModel: "Nano Banana Pro",
      customModels: { anthropic: [{ id: "claude-sonnet-5-5" }] },
    },
  });
  assert.deepEqual(await custom.migrateReplacedModels(), {});
  assert.deepEqual(custom.writes, []);
  assert.equal(custom.registry.getModelByIdentifier("claude-sonnet-5-5"), null);
  const empty = harness({});
  assert.deepEqual(await empty.migrateReplacedModels(), {});
  assert.deepEqual(empty.writes, []);
});
