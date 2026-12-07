import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as CTX } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { CompactionTask, createRegistry, Harness, hook, MemoryStorage, type TaskId } from "@earendil-works/pi-durable";
import { HARNESS_COMPACTION, helperCompaction } from "./compaction-policy.ts";

test("Sol starts background compaction on a large context while preserving recent owner input", async () => {
  const faux = fauxProvider({ provider: "openai-codex", models: [{ id: "gpt-6.2-sol", contextWindow: 500000 }] });
  faux.setResponses([fauxAssistantMessage("Acknowledged"), fauxAssistantMessage("Recent instruction retained")]);
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  let compactStarted!: (task: TaskId) => void;
  const started = new Promise<TaskId>((resolve) => { compactStarted = resolve; });
  registry.install({ name: "test-compaction", hooks: [hook(CompactionTask, {
    beforeCompact(_request, api) {
      compactStarted(api.taskId);
      return { summary: "Synthetic older context" };
    },
  })] });
  const harness = await Harness.open(new MemoryStorage(), { models, registry, settings: { compaction: HARNESS_COMPACTION } }, CTX);
  try {
    const root = await harness.root(CTX, { agent: { model: { provider: "openai-codex", modelId: "gpt-6.2-sol" } } });
    for (let index = 0; index < 4; index++) {
      await (await root.submit({ type: "write", entry: { kind: "test.history", model: [{ role: "user", content: `History ${index}: ${"abcd".repeat(100000)}`, timestamp: index }] } }, CTX)).wait(CTX);
    }
    const submitted = await root.submit({ type: "input", content: "Owner: keep the latest synthetic limit at 42.30." }, CTX);
    assert.equal((await submitted.wait(CTX)).status, "done");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const task = await Promise.race([started, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("background compaction did not start")), 5000); })]).finally(() => clearTimeout(timer));
    assert.equal((await harness.waitForTask(task, CTX)).state.outcome.status, "completed");
    const view = await root.context(CTX);
    const text = JSON.stringify(view.messages);
    assert.match(text, /Synthetic older context/);
    assert.match(text, /Owner: keep the latest synthetic limit at 42\.30/);
  } finally {
    await harness.close(CTX);
  }
});

test("helpers on Sol keep their prior background threshold and other inherited settings", () => {
  const inherited = { keepRecentTokens: 54000, modelOverrides: { "openai-codex/gpt-6.2-sol": { reserveTokens: 20000 } } };
  assert.deepEqual(helperCompaction({ provider: "openai-codex", modelId: "gpt-6.2-sol" }, inherited), {
    keepRecentTokens: 54000,
    modelOverrides: { "openai-codex/gpt-6.2-sol": { reserveTokens: 20000, backgroundTokens: 32768 } },
  });
  assert.deepEqual(helperCompaction({ provider: "meta", modelId: "muse-spark-1.3-contributor" }, inherited), inherited);
});
