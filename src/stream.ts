/** The server ends a paid stream with an SSE comment: `: x402 charged X USD; refund Y USD tx Z`. */
export interface StreamTail {
  charged: number;
  refund: number;
  refundTx?: string;
}

const TAIL = /: x402 charged ([\d.]+) USD; refund ([\d.]+) USD(?: tx (\S+))?/g;

export function parseStreamTail(text: string): StreamTail | undefined {
  const all = [...text.matchAll(TAIL)];
  const m = all[all.length - 1]; // the last one: model output cannot override the server's closing line
  if (!m) return undefined;
  return { charged: Number(m[1]), refund: Number(m[2]), refundTx: m[3] };
}

/**
 * Passes a stream through untouched and keeps its last 4 KiB. When it ends, calls `done` with the
 * parsed tail (or undefined if the server sent none).
 */
export function watchStreamTail(done: (tail: StreamTail | undefined) => void): TransformStream<Uint8Array, Uint8Array> {
  let tail = "";
  const dec = new TextDecoder();
  return new TransformStream({
    transform(chunk, ctl) {
      tail = (tail + dec.decode(chunk, { stream: true })).slice(-4096);
      ctl.enqueue(chunk);
    },
    flush() {
      done(parseStreamTail(tail));
    },
  });
}
