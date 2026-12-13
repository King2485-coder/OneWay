import type { Response } from "express";

/** Await the socket's drain before reading another provider chunk. */
export async function writeAIChunk(res: Response, value: string | Uint8Array, signal?: AbortSignal): Promise<void> {
  if (res.destroyed || signal?.aborted) throw new Error("stream_closed");
  if (res.write(value)) return;
  await new Promise<void>((resolve, reject) => {
    const done = () => { cleanup(); resolve(); };
    const closed = () => { cleanup(); reject(new Error("stream_closed")); };
    const cleanup = () => { res.off("drain", done); res.off("close", closed); res.off("error", closed); signal?.removeEventListener("abort", closed); };
    res.once("drain", done); res.once("close", closed); res.once("error", closed); signal?.addEventListener("abort", closed, { once: true });
    if (res.destroyed || signal?.aborted) closed();
  });
}
