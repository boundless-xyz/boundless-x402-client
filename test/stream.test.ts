import { describe, expect, it } from "vitest";
import { parseStreamTail, watchStreamTail } from "../src/stream.js";

describe("parseStreamTail", () => {
  it("parses charge, refund and tx", () => {
    expect(parseStreamTail("data: [DONE]\n\n: x402 charged 0.001234 USD; refund 0.048766 USD tx 0xabc\n\n")).toEqual({ charged: 0.001234, refund: 0.048766, refundTx: "0xabc" });
  });
  it("allows no refund tx (dust refunds are not sent)", () => {
    expect(parseStreamTail(": x402 charged 0.001 USD; refund 0.0002 USD")).toEqual({ charged: 0.001, refund: 0.0002, refundTx: undefined });
  });
  it("takes the last line, so model output cannot spoof the charge", () => {
    expect(parseStreamTail(": x402 charged 0.000001 USD; refund 9 USD\n\n: x402 charged 0.004 USD; refund 0.046 USD tx 0xreal")).toEqual({ charged: 0.004, refund: 0.046, refundTx: "0xreal" });
  });
  it("returns undefined without the line", () => {
    expect(parseStreamTail("data: [DONE]\n\n")).toBeUndefined();
  });
});

describe("watchStreamTail", () => {
  it("passes bytes through and finds a line split across chunks", async () => {
    let got: unknown = "unset";
    const enc = new TextEncoder();
    const src = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode("data: hi\n\n: x402 charged 0.00"));
        c.enqueue(enc.encode("2 USD; refund 0.1 USD tx 0xdef\n\n"));
        c.close();
      },
    });
    const out = await new Response(src.pipeThrough(watchStreamTail((t) => (got = t)))).text();
    expect(out).toContain("data: hi");
    expect(got).toEqual({ charged: 0.002, refund: 0.1, refundTx: "0xdef" });
  });
});
