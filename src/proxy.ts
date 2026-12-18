import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { ChargeEvent } from "./client.js";

/** /v1/* on the proxy is /x402/v1/* upstream. Returns undefined for anything else. */
export function routeUpstream(upstream: string, pathAndQuery: string): string | undefined {
  const path = pathAndQuery.split("?")[0]!;
  if (path !== "/v1" && !path.startsWith("/v1/")) return undefined;
  return `${upstream.replace(/\/+$/, "")}/x402${pathAndQuery}`;
}

export interface ProxyOptions {
  /** A fetch that pays 402s (createBoundless().fetch). */
  payFetch: typeof fetch;
  upstream: string;
  log?: (line: string) => void;
}

export function formatCharge(e: ChargeEvent): string {
  const usd = (n: number) => `$${n.toFixed(6)}`;
  let line = `${e.path} ${e.status} charged ${usd(e.charged)}`;
  if (e.hold !== undefined) line += ` (hold ${usd(e.hold)}, refund ${usd(e.refund ?? 0)}${e.refundTx ? ` tx ${e.refundTx}` : ""})`;
  if (e.tx) line += ` tx ${e.tx}`;
  return line;
}

/** Local OpenAI-compatible proxy. Bind it to 127.0.0.1 only: whoever reaches the port spends the wallet. */
export function createProxy(opts: ProxyOptions): Server {
  const log = opts.log ?? (() => {});
  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const target = routeUpstream(opts.upstream, req.url ?? "/");
    if (!target) {
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "only /v1/* is proxied" } }));
      return;
    }
    const ac = new AbortController();
    res.on("close", () => { if (!res.writableEnded) ac.abort(); });
    try {
      const method = req.method ?? "GET";
      const body = method === "GET" || method === "HEAD" ? undefined : Buffer.concat(await Readable.from(req).toArray() as Buffer[]);
      const init: RequestInit = { method, headers: { "content-type": req.headers["content-type"] ?? "application/json" }, body, signal: ac.signal };
      const up = await opts.payFetch(target, init);
      if (!up.headers.get("PAYMENT-RESPONSE") && up.status !== 402) log(`${new URL(target).pathname} ${up.status} (free)`);
      const headers: Record<string, string> = { "content-type": up.headers.get("content-type") ?? "application/json" };
      res.writeHead(up.status, headers);
      if (!up.body) return void res.end();
      Readable.fromWeb(up.body as never).on("error", () => res.destroy()).pipe(res);
    } catch (error) {
      if (ac.signal.aborted) return;
      log(`${req.url} error: ${(error as Error).message}`);
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `proxy error: ${(error as Error).message}` } }));
    }
  });
}
