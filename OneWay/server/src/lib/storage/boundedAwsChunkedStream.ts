import { Readable } from "node:stream";
import { uploadStreamHighWaterMark } from "./streamFile";

interface IncrementalChecksum {
  update(chunk: Uint8Array): void | Promise<void>;
  digest(): Promise<Uint8Array>;
}

/** The existing S3 SDK supplies every algorithm/encoding implementation. */
export interface AwsChunkedStreamOptions {
  base64Encoder?: (bytes: Uint8Array) => string;
  bodyLengthChecker: (body: unknown) => number | undefined;
  checksumAlgorithmFn?: new () => IncrementalChecksum;
  checksumLocationName?: string;
  streamHasher?: unknown;
}

/** Preserve AWS's chunk/trailer wire format while propagating destination
 * backpressure. The pinned SDK's data-event wrapper ignores push(false),
 * allowing a slow destination to queue the entire payload in a Readable.
 * Checksum selection, request headers, signing and response validation remain
 * with the SDK; only its Node body-framing implementation is replaced. */
export function boundedAwsChunkedEncodingStream(source: Readable, options: AwsChunkedStreamOptions): Readable {
  if (!(source instanceof Readable)) throw new TypeError("Node readable required for S3 streaming");
  const { base64Encoder, bodyLengthChecker, checksumAlgorithmFn, checksumLocationName, streamHasher } = options;
  // Keep the pinned SDK's exact decision about whether a checksum is required.
  const checksumRequired = base64Encoder !== undefined && checksumAlgorithmFn !== undefined && checksumLocationName !== undefined && streamHasher !== undefined;
  const checksum = checksumRequired ? new checksumAlgorithmFn() : undefined;
  async function* encode() {
    try {
      for await (const value of source) {
        const chunk = Buffer.isBuffer(value) ? value
          : typeof value === "string" ? Buffer.from(value)
          : value instanceof Uint8Array ? Buffer.from(value.buffer, value.byteOffset, value.byteLength) : undefined;
        if (!chunk) throw new TypeError("S3 stream must contain bytes");
        if (chunk.byteLength === 0) continue;
        const length = bodyLengthChecker(chunk);
        if (typeof length !== "number" || !Number.isSafeInteger(length) || length !== chunk.byteLength) throw new Error("Invalid S3 chunk length");
        // The SDK-selected incremental checksum sees only chunks requested by
        // the destination. Its separate streamHasher pipe would drain eagerly.
        await checksum?.update(chunk);
        yield Buffer.from(length.toString(16) + "\r\n");
        yield chunk;
        yield Buffer.from("\r\n");
      }
      yield Buffer.from("0\r\n");
      if (checksumRequired) {
        yield Buffer.from(checksumLocationName + ":" + base64Encoder(await checksum!.digest()) + "\r\n");
        yield Buffer.from("\r\n");
      }
    } finally { if (!source.destroyed) source.destroy(); }
  }
  const encoded = Readable.from(encode(), { objectMode: false, highWaterMark: uploadStreamHighWaterMark });
  // Also covers cancellation before the generator's first pull, or while its
  // source read is pending. No caller-owned unrelated stream is involved.
  encoded.once("close", () => { if (!source.destroyed) source.destroy(); });
  return encoded;
}
