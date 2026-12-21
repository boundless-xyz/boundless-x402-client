import { decodePaymentResponseHeader } from "@x402/core/http";
import { toClientEvmSigner } from "@x402/evm";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { UptoEvmScheme } from "@x402/evm/upto/client";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { createPublicClient, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createSiweMessage, generateSiweNonce } from "viem/siwe";
import { NETWORKS, TOPUP_MAX_USD, TOPUP_MIN_USD, type NetworkName } from "./networks.js";
import { watchStreamTail } from "./stream.js";

export interface BoundlessOptions {
  /** Wallet private key, 0x-prefixed hex. Never logged. */
  privateKey: string;
  network: NetworkName;
  /** Override the API host (default: prod for "base", staging for "base-sepolia"). */
  baseUrl?: string;
  /** Override the Base RPC the client reads from to sign the sponsored permit. */
  rpcUrl?: string;
  /** Called once per paid request, after the charge is known (for a stream, after its last byte). */
  onCharge?: (event: ChargeEvent) => void;
}

export interface ChargeEvent {
  path: string;
  status: number;
  /** USD charged. For a stream this is the real charge from the stream tail. */
  charged: number;
  /** USD held up front (streams only). */
  hold?: number;
  /** USD refunded (streams only). */
  refund?: number;
  tx?: string;
  refundTx?: string;
}

export interface TopupResult {
  status: "credited" | "settled";
  wallet: string;
  credited_usd: string;
  total_credited_usd?: string;
  transaction: string;
  base_url?: string;
  /** Present once, on the wallet's first top-up. */
  api_key?: string;
  key_note?: string;
  message?: string;
}
export interface KeyResult { wallet: string; api_key: string; base_url: string; key_note: string }
export interface BalanceResult { wallet: string; credited_usd: string; spent_usd: string; remaining_usd: string; pending_usd: string }

export class BoundlessError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string) {
    super(message);
    this.name = "BoundlessError";
  }
}

export function normalizeKey(raw: string): Hex {
  const k = raw.trim().startsWith("0x") ? raw.trim() : `0x${raw.trim()}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(k)) throw new BoundlessError("the wallet key must be 64 hex characters (0x-prefixed or not)");
  return k as Hex;
}

/** The wallet signs payments for whoever answers at this URL: require https, except for a local server. */
export function assertSecureUrl(url: string) {
  let u: URL;
  try { u = new URL(url); } catch { throw new BoundlessError("the base URL is not a valid URL"); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(local && u.protocol === "http:")) throw new BoundlessError("the base URL must be https (http only for localhost)");
}

/** Drops trailing slashes without a regex (CodeQL js/polynomial-redos). */
export const strip = (u: string) => {
  let end = u.length;
  while (end > 0 && u[end - 1] === "/") end--;
  return u.slice(0, end);
};

/** Balance by API key alone: no wallet needed. */
export async function balanceByKey(key: string, opts: { network: NetworkName; baseUrl?: string }): Promise<BalanceResult> {
  const net = NETWORKS[opts.network];
  if (!net) throw new BoundlessError(`network must be "base" or "base-sepolia"`);
  const baseUrl = strip(opts.baseUrl ?? net.baseUrl);
  assertSecureUrl(baseUrl);
  const res = await fetch(`${baseUrl}/x402/v1/balance`, { headers: { authorization: `Bearer ${key}` } });
  const text = await res.text();
  let body: unknown;
  try { body = JSON.parse(text); } catch { body = undefined; }
  if (!res.ok) {
    const e = (body as { error?: { message?: string; code?: string } | string } | undefined)?.error;
    const message = typeof e === "string" ? e : e?.message ?? text.slice(0, 300);
    throw new BoundlessError(`${res.status}: ${message}`, res.status, typeof e === "object" ? e?.code : undefined);
  }
  return body as BalanceResult;
}

export function createBoundless(opts: BoundlessOptions) {
  const net = NETWORKS[opts.network];
  if (!net) throw new BoundlessError(`network must be "base" or "base-sepolia"`);
  const baseUrl = strip(opts.baseUrl ?? net.baseUrl);
  assertSecureUrl(baseUrl);
  const rpcUrl = opts.rpcUrl ?? net.rpcUrl;
  const account = privateKeyToAccount(normalizeKey(opts.privateKey));
  const signer = toClientEvmSigner(account, createPublicClient({ chain: net.chain, transport: http(rpcUrl) }) as never);

  // Per request: upto (non-stream, pays only what was used), exact (streams, and the fallback).
  const perRequest = new x402Client()
    .register(net.caip2, new UptoEvmScheme(signer, { rpcUrl }))
    .register(net.caip2, new ExactEvmScheme(signer, { rpcUrl }));
  const payFetch = wrapFetchWithPayment(fetch, perRequest);

  const paidFetch: typeof fetch = async (input, init) => {
    const res = await payFetch(input, init);
    const url = new URL(input instanceof Request ? input.url : String(input));
    const path = url.pathname;
    const receiptHeader = res.headers.get("PAYMENT-RESPONSE");
    if (!receiptHeader || !opts.onCharge) return res;
    const r = decodePaymentResponseHeader(receiptHeader) as { transaction?: string; amount?: string };
    const paid = Number(r.amount ?? 0) / 1e6;
    const isStream = (res.headers.get("content-type") ?? "").includes("event-stream");
    if (!isStream || !res.body) {
      opts.onCharge({ path, status: res.status, charged: paid, tx: r.transaction });
      return res;
    }
    // A stream: the receipt is the hold. The real charge and the refund come in the last line.
    const body = res.body.pipeThrough(
      watchStreamTail((tail) =>
        opts.onCharge!({ path, status: res.status, hold: paid, charged: tail?.charged ?? paid, refund: tail?.refund ?? 0, tx: r.transaction, refundTx: tail?.refundTx }),
      ),
    );
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  };

  async function json<T>(res: Response): Promise<T> {
    const text = await res.text();
    let body: unknown;
    try { body = JSON.parse(text); } catch { body = undefined; }
    if (!res.ok && res.status !== 202) {
      const e = (body as { error?: { message?: string; code?: string } | string } | undefined)?.error;
      const message = typeof e === "string" ? e : e?.message ?? text.slice(0, 300);
      throw new BoundlessError(`${res.status}: ${message}`, res.status, typeof e === "object" ? e?.code : undefined);
    }
    return body as T;
  }

  function siwx(statement: string, path: string) {
    const issuedAt = new Date();
    const message = createSiweMessage({
      address: account.address,
      chainId: net.chain.id,
      domain: new URL(baseUrl).host,
      uri: `${baseUrl}${path}`,
      nonce: generateSiweNonce(),
      version: "1",
      statement,
      issuedAt,
      expirationTime: new Date(issuedAt.getTime() + 300_000),
    });
    return { message, sign: () => account.signMessage({ message }) };
  }

  return {
    address: account.address,
    baseUrl,
    /** fetch that pays 402s. Point it at `${baseUrl}/x402/v1/...`. */
    fetch: paidFetch,

    /** Pay `amountUsd` once (exact, EIP-3009) and get a normal API key. The key comes back on the wallet's first top-up only; use recoverKey() after that. */
    async topup(amountUsd: number): Promise<TopupResult> {
      if (!Number.isFinite(amountUsd) || amountUsd < TOPUP_MIN_USD || amountUsd > TOPUP_MAX_USD) throw new BoundlessError(`a top-up is from $${TOPUP_MIN_USD} to $${TOPUP_MAX_USD}`);
      const amount = amountUsd.toFixed(2).replace(/\.00$/, "");
      // The x402 client refuses any single payment over $1 by default: raise it to this top-up.
      const exactOnly = new x402Client()
        .register(net.caip2, new ExactEvmScheme(signer, { rpcUrl }))
        .setSpendControls({ maxAmountPerPayment: amountUsd } as never);
      const res = await wrapFetchWithPayment(fetch, exactOnly)(`${baseUrl}/x402/v1/topup?amount=${amount}`, { method: "POST" });
      return json<TopupResult>(res);
    },

    /** Remaining balance. With a key, reads by key; without, signs a SIWX message with the wallet. */
    async balance(key?: string): Promise<BalanceResult> {
      const url = `${baseUrl}/x402/v1/balance`;
      if (key) return json(await fetch(url, { headers: { authorization: `Bearer ${key}` } }));
      const s = siwx("Read the Boundless x402 balance of this wallet.", "/x402/v1/balance");
      return json(await fetch(url, { headers: { "x-siwx-message": Buffer.from(s.message).toString("base64"), "x-siwx-signature": await s.sign() } }));
    },

    /** Issue a new API key for this wallet (SIWX). The previous key stops working. */
    async recoverKey(): Promise<KeyResult> {
      const s = siwx("Issue a new Boundless API key for this wallet. The previous key stops working.", "/x402/v1/key");
      const res = await fetch(`${baseUrl}/x402/v1/key`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: s.message, signature: await s.sign() }) });
      return json(res);
    },
  };
}

/** Just the paying fetch. */
export function createBoundlessFetch(opts: BoundlessOptions): typeof fetch {
  return createBoundless(opts).fetch;
}
