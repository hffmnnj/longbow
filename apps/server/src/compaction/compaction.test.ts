import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import { BACKGROUND_CONTEXT as CTX } from "@earendil-works/chord/context";
import { InMemoryCredentialStore, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { metaProvider } from "@earendil-works/pi-ai/providers/meta";
import { createRegistry, Harness, MemoryStorage, type Conversation } from "@earendil-works/pi-durable";
import type { Logger } from "../ports.ts";
import { encodeCheckpoint, FALLBACK, replayPayload } from "./checkpoint.ts";
import { nativeCompactionExtension, withCompactionReplay } from "./index.ts";
import { codexProvider } from "../agent/codex-models.ts";
import { compactRemotely } from "./remote.ts";

const item = { type: "compaction" as const, encrypted_content: "opaque-test-only" };
const messages: Message[] = [{ role: "user", content: "Remember the test portfolio.", timestamp: 1 }];
const modelRef = { provider: "openai-codex", modelId: "gpt-6.2-sol" };
const wrapped = (summary: string): string => `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${summary}\n</summary>`;
const markerMessage = (summary: string) => ({ role: "user", content: [{ type: "input_text", text: wrapped(summary) }] });

function sse(events: unknown[]): Response {
  const bytes = new TextEncoder().encode(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      // Exercise pi-ai's actual fragmented SSE parser, not a fake provider event iterator.
      for (let index = 0; index < bytes.length; index += 7) controller.enqueue(bytes.slice(index, index + 7));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}

function compactSse(output: unknown[] = [item], usage: unknown = { input_tokens: 20, output_tokens: 5 }): Response {
  return sse([
    ...output.map((value) => ({ type: "response.output_item.done", item: value })),
    { type: "response.completed", response: { status: "completed", output, usage } },
  ]);
}

async function requestBody(init: RequestInit | undefined): Promise<Record<string, unknown>> {
  const bytes = Buffer.from(await new Response(init?.body).arrayBuffer());
  const text = new Headers(init?.headers).get("content-encoding") === "zstd" ? zstdDecompressSync(bytes).toString() : bytes.toString();
  return JSON.parse(text) as Record<string, unknown>;
}

function textSse(): Response {
  const message = { type: "message", role: "assistant", id: "msg_test", status: "completed", content: [{ type: "output_text", text: "Regular text summary", annotations: [] }] };
  return sse([{ type: "response.output_item.done", output_index: 0, item: message }, { type: "response.completed", response: {
    id: "resp_test", status: "completed", output: [message],
    usage: { input_tokens: 20, output_tokens: 5 },
  } }]);
}

async function testModels(fakeFetch?: typeof fetch) {
  const credentials = new InMemoryCredentialStore();
  const claims = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" } })).toString("base64url");
  await credentials.modify("openai-codex", async () => ({ type: "oauth", access: `test.${claims}.test`, refresh: "test", expires: Date.now() + 3_600_000 }));
  await credentials.modify("meta", async () => ({ type: "oauth", access: `test.${claims}.test`, refresh: "test", expires: Date.now() + 3_600_000 }));
  const models = createModels({ credentials });
  const provider = withCompactionReplay(codexProvider());
  models.setProvider(fakeFetch === undefined ? provider : {
    ...provider,
    streamSimple(model, context, options) {
      return provider.streamSimple(model, context, { ...options, fetch: fakeFetch, transport: "sse" });
    },
  });
  const model = models.getModel(modelRef.provider, modelRef.modelId);
  assert.ok(model);
  return { models, model, credentials };
}

test("remote request uses Codex Responses, a final compaction trigger, and validated single encrypted item", async () => {
  const { models, model } = await testModels();
  let requests = 0;
  const result = await compactRemotely(models, model, messages, { fetch: async (url, init) => {
    requests++;
    assert.equal(String(url), "https://chatgpt.com/backend-api/codex/responses");
    const body = await requestBody(init);
    assert.equal(body["model"], "gpt-6.2-sol");
    assert.equal(body["store"], false);
    assert.equal(body["stream"], true);
    assert.deepEqual(body["input"], [
      { role: "user", content: [{ type: "input_text", text: "Remember the test portfolio." }] },
      { type: "compaction_trigger" },
    ]);
    return compactSse();
  } });
  assert.deepEqual(result, { item, usage: { inputTokens: 20, outputTokens: 5 } });
  assert.equal(requests, 1);
});

test("native usage keeps cached input separate without adding it to the provider total", async () => {
  const { models, model } = await testModels();
  const result = await compactRemotely(models, model, messages, { fetch: async () => compactSse([item], {
    input_tokens: 1234, output_tokens: 56, input_tokens_details: { cached_tokens: 900 }, ignored: "private response text",
  }) });
  assert.deepEqual(result, { item, usage: { inputTokens: 1234, outputTokens: 56, cachedInputTokens: 900 } });
});

for (const invalid of [null, {}, { input_tokens: -1, output_tokens: 5 }, { input_tokens: 4, output_tokens: 5, input_tokens_details: { cached_tokens: 6 } }]) {
  test("missing or invalid usage does not invalidate a native checkpoint", async () => {
    const { models, model } = await testModels();
    const result = await compactRemotely(models, model, messages, { fetch: async () => compactSse([item], invalid) });
    assert.deepEqual(result, { item });
  });
}

for (const [name, response] of [
  ["zero items", () => compactSse([])],
  ["multiple items", () => compactSse([item, { ...item, encrypted_content: "another" }])],
  ["empty ciphertext", () => compactSse([{ ...item, encrypted_content: "" }])],
  ["failed completion", () => sse([{ type: "response.completed", response: { status: "failed", output: [item] } }])],
  ["truncated stream", () => sse([{ type: "response.output_item.done", item }])],
  ["HTTP failure", () => new Response("private error body", { status: 503 })],
] as const) {
  test(`remote compaction rejects ${name} without exposing the provider body`, async () => {
    const { models, model } = await testModels();
    await assert.rejects(compactRemotely(models, model, messages, { fetch: async () => response() }), /^Error: compaction_(request_failed|response_invalid)$/);
  });
}

test("replay replaces only the exact wrapped summary and preserves later inputs without mutating stored text", () => {
  const summary = encodeCheckpoint(item);
  const later = { role: "user", content: [{ type: "input_text", text: "Continue" }] };
  const payload = { model: "gpt-6.2-sol", input: [markerMessage(summary), later] };
  assert.deepEqual(replayPayload(payload, true), { ...payload, input: [item, later] });
  assert.equal(payload.input[0]?.content[0]?.text, wrapped(summary));
  assert.deepEqual(replayPayload(payload, false), { ...payload, input: [markerMessage(`${FALLBACK}\n${FALLBACK}`), later] });
});

test("absent sentinels leave the exact payload unchanged; malformed and embedded markers degrade to readable fallback", () => {
  const payload = { input: [{ role: "user", content: [{ type: "input_text", text: "normal" }] }] };
  assert.equal(replayPayload(payload, true), payload);
  assert.equal(replayPayload(payload, false), payload);
  const malformed = { input: [markerMessage(`${FALLBACK}\n[LONGBOW_CODEX_COMPACTION_V1:broken]`)] };
  assert.deepEqual(replayPayload(malformed, true), { input: [markerMessage(`${FALLBACK}\n${FALLBACK}`)] });
  const transcript = { input: [{ role: "user", content: [{ type: "input_text", text: `Transcript: ${wrapped(encodeCheckpoint(item))}` }] }] };
  assert.ok(!JSON.stringify(replayPayload(transcript, true)).includes("LONGBOW_CODEX_COMPACTION"));
});

test("a conversation copied or switched to Meta sends only readable fallback, never the sentinel or opaque item", async () => {
  const { models, credentials } = await testModels();
  await credentials.modify("meta", async () => ({ type: "api_key", key: "test-only-key" }));
  const provider = withCompactionReplay(metaProvider());
  let sent: unknown;
  models.setProvider({ ...provider, streamSimple(model, context, options) {
    return provider.streamSimple(model, context, { ...options, fetch: async (_url, init) => {
      sent = await requestBody(init);
      return textSse();
    } });
  } });
  const meta = models.getModel("meta", "muse-spark-1.3");
  assert.ok(meta);
  const answer = await models.completeSimple(meta, { messages: [{ role: "user", content: wrapped(encodeCheckpoint(item)), timestamp: 1 }] }, { maxRetries: 0 });
  assert.equal(answer.stopReason, "stop");
  assert.ok(sent);
  const serialized = JSON.stringify(sent);
  assert.ok(serialized.includes(FALLBACK));
  assert.ok(!serialized.includes("LONGBOW_CODEX_COMPACTION"));
  assert.ok(!serialized.includes("opaque-test-only"));
});

async function populate(conversation: Conversation): Promise<void> {
  for (let index = 0; index < 3; index++) {
    const submission = await conversation.submit({ type: "write", entry: { kind: "test.history", model: [{ role: "user", content: `History ${index}: ${"portfolio ".repeat(100)}`, timestamp: index }] } }, CTX);
    await submission.wait(CTX);
  }
}

for (const scenario of ["native", "native missing usage", "network failure", "invalid response", "meta", "other codex model", "child", "embedded malformed marker"] as const) {
  test(`pi-durable compaction integration: ${scenario}`, async () => {
    let triggers = 0;
    let summaries = 0;
    const { models } = await testModels(async (_url, init) => {
      const body = await requestBody(init);
      const input = body["input"];
      assert.ok(Array.isArray(input));
      if (input.at(-1)?.type === "compaction_trigger") {
        triggers++;
        if (triggers === 2) assert.deepEqual(input.filter((entry) => entry.type === "compaction"), [item], "repeated compaction must replay the prior checkpoint");
        if (scenario === "network failure") throw new Error("never log private transport details");
        if (scenario === "invalid response") return compactSse([]);
        if (scenario === "native missing usage") return compactSse([item], null);
        return compactSse();
      }
      summaries++;
      assert.ok(!JSON.stringify(body).includes("LONGBOW_CODEX_COMPACTION"));
      return textSse();
    });
    // A Codex-backed test provider lets the real built-in summarizer run for another provider identity.
    if (scenario === "meta") {
      const base = models.getProvider("openai-codex");
      assert.ok(base);
      models.setProvider({ ...base, id: "meta", getModels: () => base.getModels().map((model) => ({ ...model, provider: "meta" })) });
    }
    const warnings: unknown[] = [];
    const infos: unknown[] = [];
    const log: Logger = { info: (_msg, fields) => { infos.push(fields); }, warn: (_msg, fields) => { warnings.push(fields); }, error() {}, child() { return this; } };
    const registry = createRegistry();
    registry.install(nativeCompactionExtension(log));
    const harness = await Harness.open(new MemoryStorage(), { models, registry, settings: { compaction: { enabled: false, keepRecentTokens: 50 } } }, CTX);
    try {
      const nonnative = scenario === "other codex model" || scenario === "embedded malformed marker";
      const root = await harness.root(CTX, { agent: { model: scenario === "meta" ? { ...modelRef, provider: "meta" } : nonnative ? { ...modelRef, modelId: "gpt-6.1-terra" } : modelRef } });
      const conversation = scenario === "child" ? await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: modelRef } }, CTX) : root;
      if (scenario === "embedded malformed marker") {
        const prior = await conversation.submit({ type: "write", entry: { kind: "test.history", model: [{
          role: "user", timestamp: 0, content: [{ type: "text", text: "A prior transcript includes [LONGBOW_CODEX_COMPACTION_V1:truncated" }],
        }] } }, CTX);
        await prior.wait(CTX);
      }
      await populate(conversation);
      const task = await conversation.compact(undefined, CTX);
      const settled = await harness.waitForTask(task, CTX);
      assert.equal(settled.state.outcome.status, "completed", JSON.stringify(settled.state.outcome));
      const view = await conversation.context(CTX);
      const text = JSON.stringify(view.messages);
      if (scenario === "native") {
        assert.equal(triggers, 1);
        assert.equal(summaries, 0);
        assert.ok(text.includes("LONGBOW_CODEX_COMPACTION_V1"));
        assert.equal(infos.length, 1);
        const info = infos[0] as Record<string, unknown>;
        assert.equal(info["model"], "openai-codex/gpt-6.2-sol");
        assert.equal(info["usageReported"], true);
        assert.equal(info["inputCount"], 20);
        assert.equal(info["outputCount"], 5);
        assert.equal(info["cachedInputCount"], undefined);
        const logModule = new URL("../log.ts", import.meta.url).href;
        const rendered = spawnSync(process.execPath, ["--input-type=module", "-e", `import { createLogger } from ${JSON.stringify(logModule)}; let s=""; for await (const c of process.stdin) s+=c; createLogger("test").info("native Codex compaction", JSON.parse(s));`], { input: JSON.stringify(info), encoding: "utf8" });
        assert.equal(rendered.status, 0, rendered.stderr);
        const logged = JSON.parse(rendered.stdout) as Record<string, unknown>;
        assert.equal(logged["inputCount"], 20, "production log redaction must not hide usage");
        assert.equal(logged["outputCount"], 5);
        await populate(conversation);
        const repeated = await harness.waitForTask(await conversation.compact(undefined, CTX), CTX);
        assert.equal(repeated.state.outcome.status, "completed");
        assert.equal(triggers, 2);
        assert.equal(summaries, 0);
        assert.equal(infos.length, 2);
      } else if (scenario === "native missing usage") {
        assert.equal(triggers, 1);
        assert.equal(summaries, 0);
        assert.ok(text.includes("LONGBOW_CODEX_COMPACTION_V1"));
        const info = infos[0] as Record<string, unknown>;
        assert.equal(info["usageReported"], false);
        assert.equal(info["inputCount"], undefined);
        assert.equal(info["outputCount"], undefined);
      } else if (scenario === "embedded malformed marker") {
        assert.deepEqual(settled.state.outcome, { status: "completed", result: {} });
        assert.equal(triggers, 0);
        assert.equal(summaries, 0);
        assert.equal(view.head, undefined);
        assert.ok(text.includes("A prior transcript includes"));
      } else {
        const fallback = scenario === "network failure" || scenario === "invalid response";
        assert.equal(triggers, fallback ? 1 : 0);
        assert.equal(summaries, 1);
        assert.ok(text.includes("Regular text summary"));
        assert.ok(!text.includes("LONGBOW_CODEX_COMPACTION"));
        assert.deepEqual(warnings, fallback ? [{ reason: scenario === "network failure" ? "compaction_request_failed" : "compaction_response_invalid" }] : []);
      }
    } finally {
      await harness.close(CTX);
    }
  });
}

for (const scenario of ["network failure", "invalid response", "abort", "model switch", "child fork"] as const) {
  test(`pi-durable preserves an existing native checkpoint on ${scenario}`, { timeout: 10_000 }, async ({ signal: testSignal }) => {
    const nativeInputs: unknown[][] = [];
    const textInputs: unknown[][] = [];
    const abortableRequestStarted = Promise.withResolvers<void>();
    const { models } = await testModels(async (_url, init) => {
      const { input } = await requestBody(init);
      assert.ok(Array.isArray(input));
      if (input.at(-1)?.type !== "compaction_trigger") {
        textInputs.push(input);
        return textSse();
      }
      nativeInputs.push(input);
      if (nativeInputs.length === 1) return compactSse();
      if (scenario === "network failure") throw new Error("private transport detail");
      if (scenario === "invalid response") return compactSse([]);
      if (scenario === "abort") {
        const signal = init?.signal;
        assert.ok(signal);
        const aborted = once(signal, "abort", { signal: testSignal });
        abortableRequestStarted.resolve();
        await aborted;
        signal.throwIfAborted();
      }
      throw new Error("unexpected native compaction");
    });
    const warnings: unknown[] = [];
    const log: Logger = { info() {}, warn: (message, fields) => { warnings.push({ message, fields }); }, error() {}, child() { return this; } };
    const registry = createRegistry();
    registry.install(nativeCompactionExtension(log));
    const harness = await Harness.open(new MemoryStorage(), { models, registry, settings: { compaction: { enabled: false, keepRecentTokens: 50 } } }, CTX);
    try {
      const root = await harness.root(CTX, { agent: { model: modelRef } });
      await populate(root);
      const first = await harness.waitForTask(await root.compact(undefined, CTX), CTX);
      assert.equal(first.state.outcome.status, "completed");
      const checkpoint = (await root.context(CTX)).head;
      assert.ok(checkpoint);
      assert.deepEqual(checkpoint.model?.[0]?.content, [{ type: "text", text: wrapped(encodeCheckpoint(item)) }]);
      assert.equal(nativeInputs.length, 1);

      const conversation = scenario === "child fork"
        ? await root.fork(checkpoint.id, { ownership: { kind: "ownerless" }, agent: { model: modelRef } }, CTX)
        : root;
      if (scenario === "model switch") await conversation.configure({ model: { ...modelRef, modelId: "gpt-6.1-terra" } }, CTX);
      await populate(conversation);
      const before = await conversation.context(CTX);
      assert.equal(before.head?.id, checkpoint.id);

      const task = await conversation.compact(undefined, CTX);
      const settle = harness.waitForTask(task, CTX);
      if (scenario === "abort") {
        await Promise.race([abortableRequestStarted.promise, settle.then(() => assert.fail("compaction settled before its request could be aborted"))]);
        assert.equal(await harness.abortTask(task, CTX), "marked");
      }
      assert.deepEqual((await settle).state.outcome, scenario === "abort" ? { status: "aborted" } : { status: "completed", result: {} });
      assert.deepEqual(await conversation.context(CTX), before);
      assert.equal(textInputs.length, 0, "the built-in summarizer never sees this context");
      if (scenario === "model switch" || scenario === "child fork") {
        assert.equal(nativeInputs.length, 1, "this conversation must not try native compaction");
      } else {
        assert.equal(nativeInputs.length, 2);
        assert.deepEqual(nativeInputs[1]?.filter(isCompactionItem), [item]);
      }

      if (scenario === "model switch") await conversation.configure({ model: modelRef }, CTX);
      const resumed = await conversation.submit({ type: "continue" }, CTX);
      assert.equal((await resumed.wait(CTX)).status, "done");
      assert.equal(textInputs.length, 1, "ordinary generation continues after compaction was declined or aborted");
      assert.deepEqual(textInputs[0]?.filter(isCompactionItem), [item]);
      assert.doesNotMatch(JSON.stringify([...nativeInputs, ...textInputs, ...warnings]), /LONGBOW_CODEX_COMPACTION|private transport detail/);
    } finally {
      await harness.close(CTX);
    }
  });
}

function isCompactionItem(entry: unknown): boolean {
  return typeof entry === "object" && entry !== null && "type" in entry && entry.type === "compaction";
}
