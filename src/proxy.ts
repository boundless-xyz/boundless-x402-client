import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import type { ChargeEvent } from "./client.js";

/** The only routes the proxy forwards. No topup, key or balance: those never go through a local port. */
const ALLOWED: Record<string, string> = {
  "POST /v1/chat/completions": "/x402/v1/chat/completions",
  "POST /v1/responses": "/x402/v1/responses",
  "GET /v1/models": "/x402/v1/models",
};
export const MAX_BODY_BYTES = 10 * 1024 * 1024;

/** The upstream URL for an exact allowlisted route, else undefined. The raw path is matched as is: no decoding, no normalising, so `/v1/../x` and `%2e%2e` never match. */
export function routeUpstream(upstream: string, method: string, pathAndQuery: string): string | undefined {
  const [path, ...q] = pathAndQuery.split("?");
  const mapped = ALLOWED[`${method} ${path}`];
  if (!mapped) return undefined;
  return `${upstream.replace(/\/+$/, "")}${mapped}${q.length ? `?${q.join("?")}` : ""}`;
}

/** Browsers always send Origin on cross-origin POSTs and Sec-Fetch-Site on every request; real tools send neither. */
export function browserOrigin(h: IncomingMessage["headers"]): boolean {
  const site = h["sec-fetch-site"];
  return h.origin !== undefined || (site !== undefined && site !== "none");
}

/** Host must be this loopback listener: stops DNS rebinding. */
export function hostAllowed(host: string | undefined, port: number): boolean {
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

export interface ProxyOptions {
  /** A fetch that pays 402s (createBoundless().fetch). */
  payFetch: typeof fetch;
  upstream: string;
  log?: (line: string) => void;
  /** Session spend cap in USD. Once `spent()` reaches it, paid requests are refused with 402. */
  maxSpendUsd?: number;
  spent?: () => number;
  maxBodyBytes?: number;
}

export function formatCharge(e: ChargeEvent): string {
  const usd = (n: number) => `$${n.toFixed(6)}`;
  let line = `${e.path} ${e.status} charged ${usd(e.charged)}`;
  if (e.hold !== undefined) line += ` (hold ${usd(e.hold)}, refund ${usd(e.refund ?? 0)}${e.refundTx ? ` tx ${e.refundTx}` : ""})`;
  if (e.tx) line += ` tx ${e.tx}`;
  return line;
}

function fail(res: ServerResponse, status: number, message: string, code?: string) {
  if (!res.headersSent) res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message, ...(code ? { code } : {}) } }));
}

async function readBody(req: IncomingMessage, max: number): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > max) return undefined;
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

/** Local OpenAI-compatible proxy. Bind it to 127.0.0.1 only: whoever reaches the port spends the wallet. */
export function createProxy(opts: ProxyOptions): Server {
  const log = opts.log ?? (() => {});
  const maxBody = opts.maxBodyBytes ?? MAX_BODY_BYTES;
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const port = (server.address() as AddressInfo | null)?.port ?? 0;
    if (!hostAllowed(req.headers.host, port)) return fail(res, 403, "bad Host header: use 127.0.0.1 or localhost", "bad_host");
    if (browserOrigin(req.headers)) return fail(res, 403, "browser requests are refused: this proxy spends a wallet", "browser_refused");
    const method = req.method ?? "GET";
    const target = routeUpstream(opts.upstream, method, req.url ?? "/");
    if (!target) return fail(res, 404, "only POST /v1/chat/completions, POST /v1/responses and GET /v1/models are proxied");
    const paid = method !== "GET";
    if (paid && opts.maxSpendUsd !== undefined && (opts.spent?.() ?? 0) >= opts.maxSpendUsd) {
      return fail(res, 402, `session spend cap of $${opts.maxSpendUsd} reached: restart the proxy with a higher --max-spend`, "session_cap_reached");
    }
    const ac = new AbortController();
    res.on("close", () => { if (!res.writableEnded) ac.abort(); });
    try {
      const body = paid ? await readBody(req, maxBody) : undefined;
      if (paid && !body) return fail(res, 413, `request body over ${maxBody} bytes`);
      const init: RequestInit = { method, headers: { "content-type": req.headers["content-type"] ?? "application/json" }, body: body ? new Uint8Array(body) : undefined, signal: ac.signal };
      const up = await opts.payFetch(target, init);
      if (!up.headers.get("PAYMENT-RESPONSE") && up.status !== 402) log(`${new URL(target).pathname} ${up.status} (free)`);
      res.writeHead(up.status, { "content-type": up.headers.get("content-type") ?? "application/json" });
      if (!up.body) return void res.end();
      Readable.fromWeb(up.body as never).on("error", () => res.destroy()).pipe(res);
    } catch (error) {
      if (ac.signal.aborted) return;
      log(`${method} ${new URL(target).pathname} error: ${(error as Error).message}`);
      fail(res, 502, `proxy error: ${(error as Error).message}`);
    }
  });
  return server;
}
