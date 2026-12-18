#!/usr/bin/env node
import { createBoundless, BoundlessError } from "./client.js";
import type { NetworkName } from "./networks.js";
import { createProxy, formatCharge } from "./proxy.js";

const USAGE = `boundless-x402-client: pay Boundless inference in USDC on Base over x402.

Usage:
  boundless-x402-client proxy [--port 8402]   local OpenAI-compatible proxy on 127.0.0.1, pays each request
  boundless-x402-client topup <usd>           pay $5-$100 once, get an API key (shown once)
  boundless-x402-client balance [api-key]     remaining balance (by key, or signed by the wallet)
  boundless-x402-client key                   issue a new API key for the wallet (old key stops working)

Environment:
  BOUNDLESS_WALLET_KEY   wallet private key (required)
  BOUNDLESS_NETWORK      base (default) | base-sepolia (staging)
  BOUNDLESS_BASE_URL     override the API host
  BOUNDLESS_RPC_URL      override the Base RPC
`;

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") return void console.log(USAGE);
  const pk = process.env.BOUNDLESS_WALLET_KEY;
  if (!pk) throw new BoundlessError("set BOUNDLESS_WALLET_KEY to the wallet's private key");
  const network = (process.env.BOUNDLESS_NETWORK ?? "base") as NetworkName;
  if (network !== "base" && network !== "base-sepolia") throw new BoundlessError(`BOUNDLESS_NETWORK must be "base" or "base-sepolia"`);
  const common = { privateKey: pk, network, baseUrl: process.env.BOUNDLESS_BASE_URL, rpcUrl: process.env.BOUNDLESS_RPC_URL };

  if (cmd === "proxy") {
    const i = args.indexOf("--port");
    const port = i >= 0 ? Number(args[i + 1]) : 8402;
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new BoundlessError("--port must be a port number");
    const b = createBoundless({ ...common, onCharge: (e) => console.log(formatCharge(e)) });
    const server = createProxy({ payFetch: b.fetch, upstream: b.baseUrl, log: console.log });
    server.requestTimeout = 0;
    server.listen(port, "127.0.0.1", () => {
      console.log(`Boundless x402 proxy on http://127.0.0.1:${port}/v1 -> ${b.baseUrl}/x402/v1`);
      console.log(`payer ${b.address} on ${network}. Use any string as the API key.`);
    });
    return;
  }
  const b = createBoundless(common);
  if (cmd === "topup") {
    const usd = Number(args[0]);
    if (!args[0] || !Number.isFinite(usd)) throw new BoundlessError("usage: topup <usd>, from 5 to 100");
    const r = await b.topup(usd);
    console.log(`${r.status}: top-up of ${r.credited_usd} USD${r.total_credited_usd ? `, wallet total ${r.total_credited_usd} USD` : ""}, tx ${r.transaction}`);
    if (r.message) console.log(r.message);
    if (r.api_key) {
      console.log(`base_url: ${r.base_url}\napi_key:  ${r.api_key}\nShown once. Store it now; lost it? run: boundless-x402-client key`);
    } else if (r.status === "credited") console.log("Credited to this wallet's existing key. Lost the key? run: boundless-x402-client key");
    return;
  }
  if (cmd === "balance") {
    const r = await b.balance(args[0]);
    console.log(`wallet ${r.wallet}\ncredited ${r.credited_usd} USD, spent ${r.spent_usd} USD, remaining ${r.remaining_usd} USD${Number(r.pending_usd) ? `, pending ${r.pending_usd} USD` : ""}`);
    return;
  }
  if (cmd === "key") {
    const r = await b.recoverKey();
    console.log(`base_url: ${r.base_url}\napi_key:  ${r.api_key}\n${r.key_note}`);
    return;
  }
  throw new BoundlessError(`unknown command "${cmd}"\n\n${USAGE}`);
}

main().catch((e: unknown) => {
  console.error(`error: ${e instanceof Error ? e.message : "failed"}`);
  process.exit(1);
});
