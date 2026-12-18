import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { request } from "node:http";
import { browserOrigin, createProxy, formatCharge, hostAllowed, routeUpstream } from "../src/proxy.js";
import { BoundlessError, createBoundless, normalizeKey } from "../src/client.js";

const UP = "https://api.staging.inference.boundless.network";

describe("routeUpstream", () => {
  it("maps the three allowed routes to /x402/v1/*, keeping the query", () => {
    expect(routeUpstream(UP, "POST", "/v1/chat/completions")).toBe(`${UP}/x402/v1/chat/completions`);
    expect(routeUpstream(`${UP}/`, "POST", "/v1/responses")).toBe(`${UP}/x402/v1/responses`);
    expect(routeUpstream(UP, "GET", "/v1/models?x=1")).toBe(`${UP}/x402/v1/models?x=1`);
  });
  it("refuses everything else, including traversal and topup/key/balance", () => {
    for (const [m, p] of [
      ["GET", "/"], ["GET", "/x402/v1/models"], ["POST", "/v1evil/x"], ["POST", "/v1/../topup"], ["POST", "/v1/%2e%2e/%2e%2e/x402/v1/topup"],
      ["POST", "/v1/%2E%2E/key"], ["POST", "/v1/topup"], ["GET", "/v1/balance"], ["POST", "/v1/key"], ["GET", "/v1/chat/completions"], ["POST", "/v1/models"],
      ["POST", "/v1/chat/completions/../../x"], ["POST", "http://evil/v1/chat/completions"],
    ] as const) expect(routeUpstream(UP, m, p), `${m} ${p}`).toBeUndefined();
  });
});

describe("browser and host checks", () => {
  it("flags Origin and non-none Sec-Fetch-Site", () => {
    expect(browserOrigin({})).toBe(false);
    expect(browserOrigin({ "sec-fetch-site": "none" })).toBe(false);
    expect(browserOrigin({ origin: "https://evil.example" })).toBe(true);
    expect(browserOrigin({ "sec-fetch-site": "cross-site" })).toBe(true);
    expect(browserOrigin({ "sec-fetch-site": "same-site" })).toBe(true);
  });
  it("accepts only 127.0.0.1:port and localhost:port", () => {
    expect(hostAllowed("127.0.0.1:8402", 8402)).toBe(true);
    expect(hostAllowed("localhost:8402", 8402)).toBe(true);
    expect(hostAllowed("evil.example:8402", 8402)).toBe(false);
    expect(hostAllowed("127.0.0.1", 8402)).toBe(false);
    expect(hostAllowed(undefined, 8402)).toBe(false);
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

describe("base URL", () => {
  const k = "0x" + "11".repeat(32);
  it("requires https except for localhost", () => {
    expect(() => createBoundless({ privateKey: k, network: "base", baseUrl: "http://evil.example" })).toThrow(/https/);
    expect(() => createBoundless({ privateKey: k, network: "base", baseUrl: "ftp://x" })).toThrow(/https/);
    expect(() => createBoundless({ privateKey: k, network: "base", baseUrl: "http://localhost:8080" })).not.toThrow();
    expect(() => createBoundless({ privateKey: k, network: "base", baseUrl: "https://api.example" })).not.toThrow();
  });
});

describe("topup limits", () => {
  const b = createBoundless({ privateKey: "0x" + "11".repeat(32), network: "base-sepolia" });
  it("rejects amounts outside $5-$100 before any network call", async () => {
    await expect(b.topup(4)).rejects.toThrow(/\$5 to \$100/);
    await expect(b.topup(101)).rejects.toThrow(/\$5 to \$100/);
  });
});

/** Raw HTTP so tests can set Host, Origin and odd paths that fetch would normalise or refuse. */
function raw(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: string) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const r = request({ host: "127.0.0.1", port, method, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
    });
    r.on("error", reject);
    r.end(body);
  });
}

describe("proxy", () => {
  const seen: { url: string; body?: string }[] = [];
  const payFetch: typeof fetch = async (url, init) => {
    seen.push({ url: String(url), body: init?.body ? new TextDecoder().decode(init.body as Uint8Array) : undefined });
    return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
  };
  let spent = 0;
  const server = createProxy({ payFetch, upstream: UP, maxSpendUsd: 1, spent: () => spent, maxBodyBytes: 1000 });
  let port = 0;
  beforeAll(async () => { await new Promise<void>((r) => server.listen(0, "127.0.0.1", r)); port = (server.address() as AddressInfo).port; });
  afterAll(() => { server.close(); });
  const chat = (headers: Record<string, string> = {}, body = '{"model":"m"}') => raw(port, "POST", "/v1/chat/completions", { "content-type": "application/json", ...headers }, body);

  it("forwards POST /v1/chat/completions to /x402/v1/chat/completions with the body", async () => {
    const r = await chat();
    expect(r.status).toBe(200);
    expect(JSON.parse(r.text)).toEqual({ ok: true });
    expect(seen.at(-1)).toEqual({ url: `${UP}/x402/v1/chat/completions`, body: '{"model":"m"}' });
  });
  it("refuses a request with an Origin header (a web page) and pays nothing", async () => {
    const n = seen.length;
    expect((await chat({ origin: "https://evil.example" })).status).toBe(403);
    expect((await chat({ "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await chat({ "sec-fetch-site": "same-site" })).status).toBe(403);
    expect(seen.length).toBe(n);
  });
  it("refuses a rebound Host", async () => {
    const n = seen.length;
    expect((await chat({ host: "evil.example:" + port })).status).toBe(403);
    expect((await chat({ host: "evil.example" })).status).toBe(403);
    expect(seen.length).toBe(n);
  });
  it("404s traversal and non-allowlisted paths without forwarding", async () => {
    const n = seen.length;
    for (const p of ["/other", "/v1/../x402/v1/topup", "/v1/%2e%2e/%2e%2e/x402/v1/topup", "/v1/topup", "/v1/key", "/v1/balance"]) expect((await raw(port, "POST", p, {}, "{}")).status, p).toBe(404);
    expect(seen.length).toBe(n);
  });
  it("413s a body over the cap", async () => {
    const n = seen.length;
    expect((await chat({}, "x".repeat(2000))).status).toBe(413);
    expect(seen.length).toBe(n);
  });
  it("refuses paid requests with 402 once the session cap is reached, but still serves models", async () => {
    spent = 1;
    const n = seen.length;
    const r = await chat();
    expect(r.status).toBe(402);
    expect(JSON.parse(r.text).error.code).toBe("session_cap_reached");
    expect(seen.length).toBe(n);
    expect((await raw(port, "GET", "/v1/models")).status).toBe(200);
    spent = 0;
  });
});
