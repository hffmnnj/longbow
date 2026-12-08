import { afterEach, describe, expect, it, vi } from "vitest";
import { CSRF_HEADER } from "@rh/shared";
import { realApi } from "./api.ts";
import { fixtureOrder } from "./mock/fixtures.ts";

interface FetchCall {
  path: string;
  init: RequestInit;
}

describe("reconcileEquity api", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts the exact broker order ID with explicit confirmation once, with the CSRF header", async () => {
    const calls: FetchCall[] = [];
    const order = fixtureOrder("o1", "submitted");
    vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
      calls.push({ path: String(input), init: init ?? {} });
      return new Response(JSON.stringify(order), { status: 200, headers: { "content-type": "application/json" } });
    });

    const result = await realApi.reconcileEquity("o1", "10000000-0000-4000-8000-000000000001");

    expect(result.id).toBe("o1");
    expect(result.status).toBe("submitted");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.path).toBe("/api/orders/o1/reconcile-equity");
    expect(calls[0]?.init.method).toBe("POST");
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers[CSRF_HEADER]).toBe("1");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      brokerOrderId: "10000000-0000-4000-8000-000000000001",
      confirmed: true,
    });
  });

  it("surfaces a 409 proof failure as an ApiError without retrying", async () => {
    const calls: FetchCall[] = [];
    vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
      calls.push({ path: String(input), init: init ?? {} });
      return new Response(JSON.stringify({ error: "proof failed" }), { status: 409, headers: { "content-type": "application/json" } });
    });

    await expect(realApi.reconcileEquity("o1", "10000000-0000-4000-8000-000000000001")).rejects.toMatchObject({ status: 409 });
    expect(calls).toHaveLength(1);
  });
});

describe("confirmed buy cancellation api", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("sends the specific confirmation once with CSRF and preserves unconfirmed outcome", async () => {
    const calls: FetchCall[] = [];
    const order = fixtureOrder("o1", "partially_filled");
    vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
      calls.push({ path: String(input), init: init ?? {} });
      return new Response(JSON.stringify({ order, outcome: "unconfirmed" }), { status: 200 });
    });
    const confirmationId = "10000000-0000-4000-8000-000000000001";
    const result = await realApi.cancelTriggeredBuy("o1", confirmationId);
    expect(result.outcome).toBe("unconfirmed");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.path).toBe("/api/orders/o1/cancel-triggered-buy");
    expect((calls[0]?.init.headers as Record<string, string>)[CSRF_HEADER]).toBe("1");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ confirmed: true, confirmationId });
  });
});
