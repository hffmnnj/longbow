import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import type { ChatMessage, JournalEntry, OrderRecord, SimRun } from "@rh/shared";
import { SimRunConfigSchema } from "@rh/shared";
import type { SimService } from "./runner.ts";
import { FakeRunner } from "./suite-fake.ts";
import { createSimToolsExtension } from "./tools.ts";

const START_DATE = "2026-02-02";

/** A run service that records what the agent tool hands it and starts runs instantly. */
class FakeSim extends FakeRunner implements SimService {
  journal(): JournalEntry[] { return []; }
  orders(): OrderRecord[] { return []; }
  async messages(): Promise<ChatMessage[]> { return []; }
  async close(): Promise<void> {}
  list(): SimRun[] { return [...this.runs.values()]; }
  async defaultStartDate(): Promise<string> { return START_DATE; }
}

function simTools(sim: SimService, name: string) {
  const extension = createSimToolsExtension({ sim });
  assert.equal(extension.name, "simulations");
  const tool = (extension.tools ?? []).find((entry) => entry.name === name);
  assert.ok(tool, `expected the ${name} tool`);
  return tool;
}

const simStart = (sim: SimService) => simTools(sim, "sim_start");
const simResults = (sim: SimService) => simTools(sim, "sim_results");

/** Check the result programs receive against the schema the tool publishes. */
function assertOutputMatchesSchema(tool: { structuredOutputSchema?: object }, result: { structuredOutput?: unknown }) {
  assert.ok(tool.structuredOutputSchema, "the tool declares a structured output schema");
  const schema = tool.structuredOutputSchema as TSchema;
  assert.equal(Value.Check(schema, result.structuredOutput), true, "structured output matches the declared schema");
  return (tool.structuredOutputSchema as { properties?: Record<string, unknown> }).properties;
}

/** The structured payload sim_start returns as its text block. */
function resultJson(result: { output?: readonly unknown[] }): Record<string, unknown> {
  const text = ((result.output ?? []) as { type: string; text?: string }[])
    .filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n");
  return JSON.parse(text) as Record<string, unknown>;
}

describe("sim_start model selection", () => {
  it("defaults an omitted model to the cheaper subagent model", async () => {
    const sim = new FakeSim();
    const result = await simStart(sim).execute({ days: 3, strategy: "Buy strength." }, {} as never, {} as never);
    assert.equal(sim.started.length, 1);
    const started = sim.started[0]!;
    assert.equal(started.startedBy, "agent");
    assert.equal(started.config.model, "subagent");
    const recorded = sim.get(String(resultJson(result)["id"]));
    assert.equal(recorded?.config.model, "subagent", "the started run keeps its resolved model");
    assert.equal(resultJson(result)["model"], "subagent", "the tool reports the model the run resolved to");
  });

  it("honors an explicitly supplied main or subagent model", async () => {
    for (const model of ["main", "subagent"] as const) {
      const sim = new FakeSim();
      const result = await simStart(sim).execute({ days: 2, strategy: "Hold cash.", model }, {} as never, {} as never);
      assert.equal(sim.started.at(-1)?.config.model, model);
      assert.equal(sim.get(String(resultJson(result)["id"]))?.config.model, model);
      assert.equal(resultJson(result)["model"], model);
    }
  });

  it("forwards the other run settings unchanged", async () => {
    const sim = new FakeSim();
    const result = await simStart(sim).execute({
      days: 4, cyclesPerDay: 3, mode: "blind", execution: "ideal", seed: 7,
      strategy: "Only trade large caps.", watchlist: ["AAPL", "MSFT"],
    }, {} as never, {} as never);
    const config = sim.started[0]!.config;
    assert.deepEqual({
      days: config.days, cyclesPerDay: config.cyclesPerDay, mode: config.mode, execution: config.execution,
      seed: config.seed, startDate: config.startDate, strategy: config.strategy, watchlist: config.watchlist,
      startingCash: config.startingCash, model: config.model,
    }, {
      days: 4, cyclesPerDay: 3, mode: "blind", execution: "ideal", seed: 7, startDate: START_DATE,
      strategy: "Only trade large caps.", watchlist: ["AAPL", "MSFT"], startingCash: 1200, model: "subagent",
    });
    assert.equal(resultJson(result)["status"], "queued");
  });

  it("keeps the user and API default on the main model", () => {
    assert.equal(SimRunConfigSchema.parse({ days: 2, startingCash: 1200, cyclesPerDay: 2 }).model, "main");
  });

  it("tells the trading agent the model default in the tool description", () => {
    const description = simStart(new FakeSim()).description;
    assert.match(description, /uses the configured subagent model \(Muse Spark by default\)/i);
    assert.match(description, /pass model: "main"/i);
    assert.match(description, /^Test a strategy with an agent and the order gate/);
    assert.doesNotMatch(description, /Muse agent/i, "the lead model need not be a Muse model");
  });
});

/** A run saved before run configs recorded a model; the loader returns the stored object as-is. */
function legacyRun(): SimRun {
  return {
    id: "legacy-1", createdAt: 1, startedBy: "user", status: "done",
    config: { mode: "historical", execution: "realistic", startDate: "2025-01-06", days: 3, startingCash: 1200, cyclesPerDay: 2 },
    progress: { day: 3, days: 3, cycle: 2, cyclesPerDay: 2 },
    equity: [{ date: "2025-01-08", equity: 1215, cash: 1215, benchmark: 1205 }],
    positions: [], fills: [],
  } as unknown as SimRun;
}

describe("sim_results model disclosure", () => {
  it("reports the model an explicit run's evidence came from", async () => {
    for (const model of ["main", "subagent"] as const) {
      const sim = new FakeSim();
      const started = await simStart(sim).execute({ days: 2, strategy: "Hold cash.", model }, {} as never, {} as never);
      const results = simResults(sim);
      const result = await results.execute({ id: String(resultJson(started)["id"]) }, {} as never, {} as never);
      assert.equal(resultJson(result)["model"], model);
      assert.ok(assertOutputMatchesSchema(results, result)?.["model"], "the schema declares the model field");
    }
  });

  it("reports null, never the lead model, for a legacy run saved without one", async () => {
    const sim = new FakeSim();
    sim.runs.set("legacy-1", legacyRun());
    const results = simResults(sim);
    const result = await results.execute({ id: "legacy-1" }, {} as never, {} as never);
    assert.equal(resultJson(result)["model"], null, "a run without a recorded model is not assumed to be the lead model");
    assert.equal(resultJson(result)["status"], "done");
    assert.ok(assertOutputMatchesSchema(results, result)?.["model"], "the schema declares the model field");
  });
});
