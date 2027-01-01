const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const OpenAI = require("openai");

const compiled = new Map();
const quietConsole = { log() {}, warn() {}, error() {} };

// Load the request code without booting a Roam session or contacting providers.
function loadSource(relativePath, imports = {}, roamAlphaAPI) {
  const filename = path.resolve(__dirname, "../src", relativePath);
  if (!compiled.has(filename)) {
    compiled.set(
      filename,
      ts.transpileModule(fs.readFileSync(filename, "utf8"), {
        fileName: filename,
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2020,
        },
      }).outputText
    );
  }
  const module = { exports: {} };
  const requireStub = (id) => {
    assert.ok(Object.hasOwn(imports, id), `Unexpected import: ${id}`);
    return imports[id];
  };
  new Function(
    "require",
    "module",
    "exports",
    "roamAlphaAPI",
    "console",
    compiled.get(filename)
  )(requireStub, module, module.exports, roamAlphaAPI, quietConsole);
  return module.exports;
}

const registry = loadSource("ai/modelRegistry.js");
const regex = loadSource("utils/regex.js");
const TARGET = "gpt-image-2.6-flare";

function makeHarness({
  config = {},
  defaultModel,
  googleLibrary,
  client,
} = {}) {
  const requests = [];
  const uploads = [];
  const warnings = [];
  const counters = [];
  const store = new Map();
  const modelsInfo = loadSource("ai/modelsInfo.js", {
    "..": {
      extensionStorage: {
        get: (key) => store.get(key),
        set: (key, value) => store.set(key, value),
      },
    },
    axios: {},
    "./modelRegistry": registry,
  });
  const sdk =
    client ||
    new OpenAI({
      apiKey: "offline-test-key",
      baseURL: "https://images.example.test/v1",
      maxRetries: 0,
      fetch: async (url, init) => {
        assert.ok(
          String(url).startsWith("https://images.example.test/v1/images/")
        );
        let body = init.body;
        if (typeof body !== "string") {
          const chunks = [];
          for await (const chunk of body) chunks.push(Buffer.from(chunk));
          body = Buffer.concat(chunks).toString();
        }
        requests.push({ url: String(url), body });
        return new Response(
          JSON.stringify({
            data: [{ b64_json: Buffer.from("image bytes").toString("base64") }],
            usage: {
              input_tokens: 150,
              input_tokens_details: { text_tokens: 50, image_tokens: 100 },
              output_tokens: 200,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
    });
  const api = {
    file: {
      get: async () => new Blob(["source bytes"], { type: "image/png" }),
      upload: async ({ file }) => {
        uploads.push(file);
        return "https://files.example.test/result.png";
      },
    },
  };
  const multimodal = loadSource(
    "ai/multimodalAI.js",
    {
      "..": {
        openaiLibrary: sdk,
        defaultImageModel: defaultModel,
        googleLibrary,
      },
      "./modelsInfo": {
        updateTokenCounter: (model, usage) => {
          counters.push({ model, usage });
          modelsInfo.updateTokenCounter(model, usage);
        },
      },
      "./utils/imageTokensCalculator": loadSource(
        "ai/utils/imageTokensCalculator.js"
      ),
      "./modelRegistry": registry,
      "../utils/modelConfigHelpers": { getModelConfig: () => config },
      "../utils/regex": regex,
      openai: { toFile: OpenAI.toFile },
      "../components/Toaster": {
        AppToaster: { show: (value) => warnings.push(value) },
      },
      "./dataExtraction": {
        fileNameFromUrl: (url) => new URL(url).pathname.split("/").pop(),
      },
      "../utils/dataProcessing": {},
      "../utils/roamAPI": {},
    },
    api
  );
  return {
    ...multimodal,
    requests,
    uploads,
    warnings,
    counters,
    store,
    modelsInfo,
  };
}

test("retiring IDs, snapshot and display names resolve to Flare", () => {
  for (const id of [
    "gpt-image-1-mini",
    "gpt-image-1.5",
    "gpt-image-1.5-2025-12-16",
    "chatgpt-image-latest",
    "GPT Image 1 mini",
    "GPT Image 1.5",
    " GPT-IMAGE-1-MINI ",
  ])
    assert.equal(registry.normalizeImageGenerationModel(id), TARGET);
  for (const id of [
    null,
    undefined,
    "",
    "gpt-image-2.5-sunburst",
    "custom-image-model",
    "gemini-3-pro-image-preview",
  ]) {
    assert.equal(registry.normalizeImageGenerationModel(id), id);
  }
});

test("image pickers exclude retiring models while retaining historical rates", () => {
  const harness = makeHarness();
  const ids = registry.getImageGenerationModels().map((model) => model.id);
  assert.ok(ids.includes(TARGET));
  assert.ok(!ids.includes("gpt-image-1-mini"));
  assert.ok(!ids.includes("gpt-image-1.5"));
  assert.deepEqual(harness.modelsInfo.imageGenerationModels, ids);
  assert.equal(registry.getPricing("gpt-image-1-mini").output, 8);
  assert.equal(registry.getPricing("gpt-image-1.5").output, 32);
  assert.deepEqual(registry.getPricing(TARGET), {
    input: 5,
    inputImage: 8,
    output: 30,
  });
  assert.equal(registry.hasCapability(TARGET, "editImage"), true);
});

test("SDK generation migrates explicit legacy IDs and tracks the actual model", async () => {
  const h = makeHarness();
  let callback;
  const result = await h.imageGeneration(
    "A tree square quality max",
    "auto",
    "gpt-image-1-mini",
    (usage) => {
      callback = usage;
    }
  );
  assert.equal(h.requests.length, 1);
  assert.equal(
    h.requests[0].url,
    "https://images.example.test/v1/images/generations"
  );
  assert.deepEqual(JSON.parse(h.requests[0].body), {
    model: TARGET,
    prompt: "A tree",
    quality: "max",
    size: "1024x1024",
    background: "auto",
    moderation: "low",
  });
  assert.equal(
    result,
    `Image generated by ${TARGET}:\nhttps://files.example.test/result.png`
  );
  assert.equal(await h.uploads[0].text(), "image bytes");
  assert.deepEqual(callback, { input_tokens: 150, output_tokens: 200 });
  assert.equal(h.counters[0].model, TARGET);
  const totals = h.store.get("tokensCounter").total["gpt-image-2%466-flare"];
  assert.deepEqual(totals, { input: 210, output: 200 });
});

test("SDK editing sends migrated model, reference and mask without input_fidelity", async () => {
  const h = makeHarness();
  await h.imageGeneration(
    "Change the tree ![](https://files.example.test/tree.png) ![mask](https://files.example.test/mask.png)",
    "xhigh",
    "gpt-image-1.5"
  );
  assert.equal(h.requests.length, 1);
  assert.equal(
    h.requests[0].url,
    "https://images.example.test/v1/images/edits"
  );
  const body = h.requests[0].body;
  assert.match(body, /name="model"\r\n\r\ngpt-image-2\.6-flare/);
  assert.match(body, /name="quality"\r\n\r\nxhigh/);
  assert.match(body, /name="image"; filename=/);
  assert.match(body, /name="mask"; filename=/);
  assert.equal((body.match(/source bytes/g) || []).length, 2);
  assert.equal((body.match(/Content-Type: image\/png/g) || []).length, 2);
  assert.doesNotMatch(body, /input_fidelity|response_format/);
  assert.equal(h.uploads.length, 1);
});

test("SDK editing supports multiple reference images", async () => {
  const h = makeHarness();
  await h.imageGeneration(
    "Combine ![](https://files.example.test/a.png) ![](https://files.example.test/b.png)",
    "high",
    TARGET
  );
  assert.equal(h.requests.length, 1);
  assert.equal(
    (h.requests[0].body.match(/name="image\[\]"; filename=/g) || []).length,
    2
  );
});

test("saved config takes precedence over the legacy extension setting", async () => {
  const h = makeHarness({
    config: { defaultImageModel: "GPT Image 1 mini" },
    defaultModel: "gpt-image-2.5-sunburst",
  });
  await h.imageGeneration("A tree");
  assert.equal(JSON.parse(h.requests[0].body).model, TARGET);
  const legacy = makeHarness({ defaultModel: "gpt-image-1-mini" });
  await legacy.imageGeneration("A tree");
  assert.equal(JSON.parse(legacy.requests[0].body).model, TARGET);
});

test("missing settings fall back to Flare and an explicit current choice wins", async () => {
  const h = makeHarness();
  await h.imageGeneration("A tree");
  assert.equal(JSON.parse(h.requests[0].body).model, TARGET);
  const explicit = makeHarness({
    config: { defaultImageModel: "gpt-image-1-mini" },
  });
  await explicit.imageGeneration("A tree", "auto", "gpt-image-2.5-sunburst");
  assert.equal(
    JSON.parse(explicit.requests[0].body).model,
    "gpt-image-2.5-sunburst"
  );
});

test("missing Google key falls back before building the provider request", async () => {
  for (const model of [
    "gemini-3.1-flash-image-preview",
    "imagen-4.0-generate-001",
  ]) {
    const h = makeHarness({ defaultModel: model });
    await h.imageGeneration("A tree", "high");
    assert.equal(JSON.parse(h.requests[0].body).model, TARGET);
    assert.match(h.warnings[0].message, /Falling back to gpt-image-2\.6-flare/);
  }
});

test("a configured Google model keeps its provider", async () => {
  const calls = [];
  const model = "gemini-3.1-flash-image-preview";
  const h = makeHarness({
    defaultModel: model,
    googleLibrary: {
      apiKey: "offline-google-key",
      models: {
        generateContent: async (options) => {
          calls.push(options);
          return {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      inlineData: {
                        data: Buffer.from("image bytes").toString("base64"),
                      },
                    },
                  ],
                },
              },
            ],
          };
        },
      },
    },
  });
  const result = await h.imageGeneration("A tree");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, model);
  assert.equal(h.requests.length, 0);
  assert.equal(h.warnings.length, 0);
  assert.match(result, /Image generated by gemini-3\.1-flash-image-preview/);
});

test("extended quality stays available on 2.5 and 2.6, and clamps for older models", async () => {
  for (const [model, expected] of [
    [TARGET, "max"],
    ["gpt-image-2.5-flare", "max"],
    ["gpt-image-2.5-sunburst-2026-09-08", "max"],
    ["gpt-image-2", "high"],
  ]) {
    const h = makeHarness();
    await h.imageGeneration("A tree quality max", "auto", model);
    assert.equal(JSON.parse(h.requests[0].body).quality, expected);
  }
});

test("empty prompts never reach the SDK", async () => {
  const h = makeHarness();
  await h.imageGeneration("  ", "auto", "gpt-image-1-mini");
  assert.equal(h.requests.length, 0);
  assert.equal(h.warnings[0].intent, "danger");
});

function configHarness(defaultImageModel) {
  const config = {
    version: 2,
    defaultImageModel,
    openRouterOnlyMigrated: true,
    favoriteModels: ["GPT 6 Luna"],
  };
  const store = new Map([["modelConfig", config]]);
  const writes = [];
  const helpers = loadSource("utils/modelConfigHelpers.js", {
    "..": {
      extensionStorage: {
        get: (key) => store.get(key),
        set: async (key, value) => {
          writes.push({ key, value });
          store.set(key, value);
        },
      },
    },
    "../ai/modelRegistry": registry,
    "../ai/modelsInfo": {},
    "../ai/modelUpdates": {},
  });
  return { ...helpers, config, store, writes };
}

test("config reads and writes normalize old image defaults without mutating input", async () => {
  const h = configHarness("gpt-image-1-mini");
  assert.equal(h.getModelConfig().defaultImageModel, TARGET);
  assert.equal(h.config.defaultImageModel, "gpt-image-1-mini");
  await h.saveModelConfig(h.config);
  assert.equal(h.store.get("modelConfig").defaultImageModel, TARGET);
  assert.deepEqual(
    h.store.get("modelConfig").favoriteModels,
    h.config.favoriteModels
  );
});

test("startup persists legacy config migration once and preserves current choices", async () => {
  const h = configHarness("gpt-image-1-mini");
  await h.migrateModelConfig();
  await h.migrateModelConfig();
  assert.equal(h.store.get("modelConfig").defaultImageModel, TARGET);
  assert.equal(h.writes.length, 1);
  const current = configHarness("gpt-image-2.5-sunburst");
  await current.migrateModelConfig();
  assert.equal(current.writes.length, 0);
});

test("chat commands migrate explicit legacy selections instead of discarding them", async () => {
  let selected;
  const commands = loadSource("ai/agents/chat-agent/multimodal-commands.ts", {
    "@langchain/core/messages": {
      AIMessage: class {
        constructor(content) {
          this.content = content;
        }
      },
    },
    "../../multimodalAI": {
      imageGenerationChats: new Map(),
      imageGeneration: async (_prompt, _quality, model) => {
        selected = model;
        return "image result";
      },
    },
    "./multimodal-context-builder": {
      buildImageGenerationPrompt: (prompt) => prompt,
    },
    "../../modelsInfo": {
      imageGenerationModels: registry
        .getImageGenerationModels()
        .map((m) => m.id),
    },
    "../../..": { defaultImageModel: "gemini-3-pro-image-preview" },
    "../../modelRegistry": registry,
    "../../../utils/modelConfigHelpers": { getModelConfig: () => ({}) },
    "../../../utils/regex": regex,
    "../../aiAPIsHub": {},
    "../../responseInsertion": {},
    "./chat-agent-prompts": {},
    "../../../components/Toaster": {},
  });
  const result = await commands.handleImageGenerationCommand(
    "A tree",
    "Image generation",
    "gpt-image-1-mini",
    [],
    undefined,
    []
  );
  assert.equal(selected, TARGET);
  assert.equal(result.imageGenerationModelId, TARGET);
});
