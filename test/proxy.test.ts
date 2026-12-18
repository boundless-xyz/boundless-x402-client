import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProxy, formatCharge, routeUpstream } from "../src/proxy.js";
import { BoundlessError, createBoundless, normalizeKey } from "../src/client.js";

const UP = "https://api.staging.inference.boundless.network";

describe("routeUpstream", () => {
  it("maps /v1/* to /x402/v1/*, keeping the query", () => {
    expect(routeUpstream(UP, "/v1/chat/completions")).toBe(`${UP}/x402/v1/chat/completions`);
    expect(routeUpstream(`${UP}/`, "/v1/models?x=1")).toBe(`${UP}/x402/v1/models?x=1`);
  });
  it("refuses everything else", () => {
    expect(routeUpstream(UP, "/")).toBeUndefined();
    expect(routeUpstream(UP, "/x402/v1/models")).toBeUndefined();
    expect(routeUpstream(UP, "/v1evil/x")).toBeUndefined();
  });
});

describe("formatCharge", () => {
  it("shows hold and refund for a stream", () => {
    expect(formatCharge({ path: "/x402/v1/chat/completions", status: 200, hold: 0.05, charged: 0.002, refund: 0.048, tx: "0xa", refundTx: "0xb" })).toBe(
      "/x402/v1/chat/completions 200 charged $0.002000 (hold $0.050000, refund $0.048000 tx 0xb) tx 0xa",
    );
  });
});

describe("normalizeKey", () => {
  it("accepts with or without 0x and rejects junk without echoing it", () => {
    const hex = "ab".repeat(32);
    expect(normalizeKey(hex)).toBe(`0x${hex}`);
    expect(() => normalizeKey("not-a-key-secret")).toThrow(BoundlessError);
    try { normalizeKey("not-a-key-secret"); } catch (e) { expect((e as Error).message).not.toContain("secret"); }
  });
});

describe("topup limits", () => {
  const b = createBoundless({ privateKey: "0x" + "11".repeat(32), network: "base-sepolia" });
  it("rejects amounts outside $5-$100 before any network call", async () => {
    await expect(b.topup(4)).rejects.toThrow(/\$5 to \$100/);
    await expect(b.topup(101)).rejects.toThrow(/\$5 to \$100/);
  });
});

describe("proxy", () => {
  const seen: { url: string; body?: string }[] = [];
  const payFetch: typeof fetch = async (url, init) => {
    seen.push({ url: String(url), body: init?.body ? String(init.body) : undefined });
    return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
  };
  const server = createProxy({ payFetch, upstream: UP });
  let port = 0;
  beforeAll(async () => { await new Promise<void>((r) => server.listen(0, "127.0.0.1", r)); port = (server.address() as AddressInfo).port; });
  afterAll(() => { server.close(); });

  it("forwards POST /v1/chat/completions to /x402/v1/chat/completions with the body", async () => {
    const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"model":"m"}' });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true });
    expect(seen.at(-1)).toEqual({ url: `${UP}/x402/v1/chat/completions`, body: '{"model":"m"}' });
  });
  it("404s outside /v1", async () => {
    const r = await fetch(`http://127.0.0.1:${port}/other`);
    expect(r.status).toBe(404);
  });
});
