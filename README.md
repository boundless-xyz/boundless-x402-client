# boundless-x402-client

Pay [Boundless](https://boundless.network) inference in USDC on Base, over [x402](https://github.com/x402-foundation/x402). No account and no API key to start: your wallet is the identity.

This package gives you three things:

- a local OpenAI-compatible proxy that pays each request from your wallet, so OpenCode, Codex, Aider or any OpenAI client just works
- a deposit flow: pay once ($5 to $100), get a normal API key with that balance
- a small TypeScript library for both

Any wallet can pay, on Base mainnet and on staging (Base Sepolia, test USDC). Wallets on sanctions lists are refused before anything is charged.

## Contents

- [Install](#install)
- [Proxy quickstart](#proxy-quickstart)
- [Deposit flow](#deposit-flow)
- [CLI](#cli)
- [Library](#library)
- [Limits](#limits)
- [Networks and URLs](#networks-and-urls)

## Install

Needs Node 20 or newer.

```bash
npx @boundless.md/x402-client --help
# or
npm install @boundless.md/x402-client
```

Your wallet key goes in one environment variable. The tool reads it from nowhere else and never prints it.

```bash
export BOUNDLESS_WALLET_KEY=0x...   # a wallet that holds USDC on Base. No ETH needed: we pay the gas.
```

## Proxy quickstart

```bash
npx @boundless.md/x402-client proxy
# Boundless x402 proxy on http://127.0.0.1:8402/v1
```

Point your tool at `http://127.0.0.1:8402/v1`. The API key can be any string. The proxy maps `/v1/*` to Boundless `/x402/v1/*`, pays each request, and logs one line per request. For a stream it logs the hold, the real charge and the refund:

```text
/x402/v1/chat/completions 200 charged $0.001000 tx 0x6c76...
/x402/v1/chat/completions 200 charged $0.004100 (hold $0.052000, refund $0.047900 tx 0x91ab...) tx 0x2f0e...
```

The proxy listens on 127.0.0.1 only and forwards three routes: `POST /v1/chat/completions`, `POST /v1/responses` and `GET /v1/models`. It refuses browser requests (any `Origin` or cross-site `Sec-Fetch-Site`) and any `Host` other than `127.0.0.1` or `localhost`, so a web page cannot spend your wallet. It stops paying once the session has spent `--max-spend` USD (default 5; requests already in flight can overshoot by their holds). Request bodies are capped at 10 MiB. Do not expose the port.

Pick a model ID from `curl http://127.0.0.1:8402/v1/models`.

The OpenCode and Codex configs below are untested. Check them against your tool version.

**OpenCode** (`opencode.json`):

```json
{
  "provider": {
    "boundless": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Boundless (x402)",
      "options": { "baseURL": "http://127.0.0.1:8402/v1", "apiKey": "x402" },
      "models": { "<model id>": { "name": "<model id>" } }
    }
  }
}
```

**Codex** (`~/.codex/config.toml`):

```toml
model = "<model id>"
model_provider = "boundless"

[model_providers.boundless]
name = "Boundless (x402)"
base_url = "http://127.0.0.1:8402/v1"
env_key = "BOUNDLESS_PROXY_KEY"   # set it to any string
wire_api = "responses"
```

**Aider**:

```bash
export OPENAI_API_BASE=http://127.0.0.1:8402/v1
export OPENAI_API_KEY=x402
aider --model openai/<model id>
```

Cloak, the free desktop app for private local and cloud AI, is working with us on a desktop widget that makes this one click.

## Deposit flow

If you would rather not pay per request, deposit once and use a normal API key.

```bash
npx @boundless.md/x402-client topup 5
# credited: top-up of 5 USD, wallet total 5 USD, tx 0x...
# base_url: https://api.inference.boundless.network/v1
# api_key:  sk-...   (shown once: store it now)
```

Use `base_url` and `api_key` in any OpenAI-compatible client. Check what is left:

```bash
BOUNDLESS_API_KEY=sk-... npx @boundless.md/x402-client balance   # by key
npx @boundless.md/x402-client balance          # signed by your wallet, no key needed
```

The key is shown once, on the wallet's first top-up. Lost it? `npx @boundless.md/x402-client key` signs a message with your wallet and issues a new one. The old key stops working. Later top-ups add to the same balance.

## CLI

| Command | What |
| --- | --- |
| `proxy [--port 8402] [--max-spend 5]` | Local OpenAI-compatible proxy on 127.0.0.1 |
| `topup <usd>` | Pay $5 to $100 once, get a key (first top-up) |
| `balance` | Credited, spent and remaining USD |
| `key` | Issue a new API key (the old one stops working) |

Environment: `BOUNDLESS_WALLET_KEY` (required), `BOUNDLESS_API_KEY` (optional, for `balance`), `BOUNDLESS_NETWORK` (`base`, the default, or `base-sepolia`), `BOUNDLESS_BASE_URL`, `BOUNDLESS_RPC_URL`.

## Library

```ts
import { createBoundless, createBoundlessFetch } from "@boundless.md/x402-client";

const boundless = createBoundless({ privateKey: process.env.BOUNDLESS_WALLET_KEY!, network: "base" });

// Pay per request: upto for non-streaming, exact for streams.
const res = await boundless.fetch(`${boundless.baseUrl}/x402/v1/chat/completions`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: "<model id>", messages: [{ role: "user", content: "hi" }], max_tokens: 64 }),
});

// Or deposit and use a key.
const { api_key, base_url } = await boundless.topup(5);   // api_key only on the first top-up
const left = await boundless.balance(api_key);            // or boundless.balance() to sign with the wallet
const fresh = await boundless.recoverKey();               // new key, old one revoked

// Just the paying fetch, with a charge callback:
const pay = createBoundlessFetch({ privateKey: "0x...", network: "base", onCharge: (e) => console.log(e) });
```

`topup` raises the x402 client's per-payment cap to the top-up amount: the client refuses any single payment over $1 by default.

## Limits

- Top-up: $5 to $100 each, $500 lifetime per wallet.
- A top-up is not refundable and does not expire.
- Per request: every served request is charged at least $0.001. A request whose hold would be above $0.25 is refused before anything is charged: send less input or lower `max_tokens`.
- You are charged the tokens used, never more than the hold. Refunds under $0.0005 are not sent.
- One `upto` request per wallet runs at a time.
- Not supported over x402: `n` above 1, stored prompts or items, images or files by URL.
- Wallets on sanctions lists are refused before anything is charged.

## Networks and URLs

| `network` | Chain | API |
| --- | --- | --- |
| `base` | Base, `eip155:8453` | https://api.inference.boundless.network |
| `base-sepolia` | Base Sepolia, `eip155:84532` | https://api.staging.inference.boundless.network |

For the server details, `GET /x402/setup` on either API returns how to pay as JSON.

## License

MIT
