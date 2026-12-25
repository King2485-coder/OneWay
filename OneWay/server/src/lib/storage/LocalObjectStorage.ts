import fs from "fs";
import path from "path";
import crypto from "crypto";
import type { Readable } from "stream";
import type { ObjectStorage, ObjectPutOptions } from "./ObjectStorage";
import { atomicStreamFile, checkedStorageKey, storageFilePath, uploadStreamHighWaterMark } from "./streamFile";

/**
 * Filesystem-backed `ObjectStorage` for dev / single-host deployments.
 * "Presigned" URLs are HMAC-signed paths on the local API — anyone who
 * holds them for the TTL can fetch the object even without auth, mimicking
 * S3 presigning semantics.
 *
 * The HMAC key (`STORAGE_HMAC_SECRET`) MUST be the same across instances
 * if you ever scale beyond one. For single-host MVP, defaults to a process
 * key — fine for one box.
 */
export class LocalObjectStorage implements ObjectStorage {
  private readonly root: string;
  private readonly publicMountPath: string;
  private readonly secret: string;

  constructor(opts?: { root?: string; publicMountPath?: string; secret?: string }) {
    this.root = path.resolve(opts?.root ?? path.resolve(process.cwd(), "uploads"));
    // The Express route in voicemail.ts mounts a verifier at this path.
    this.publicMountPath = opts?.publicMountPath ?? "/api/voicemail/storage";
    this.secret = opts?.secret ?? process.env.STORAGE_HMAC_SECRET ?? crypto.randomBytes(32).toString("hex");
    fs.mkdirSync(this.root, { recursive: true });
  }

  async put(key: string, body: Buffer | Readable, _contentType: string, options: ObjectPutOptions = {}): Promise<{ key: string; bytes: number }> {
    const filePath = await storageFilePath(this.root, key, true);
    return { key, bytes: await atomicStreamFile(filePath, body, options) };
  }

  async presignedUploadUrl(key: string, _contentType: string, _expiresSeconds: number): Promise<string> {
    // Direct-to-storage upload isn't implemented for local — clients just
    // POST through `/api/voicemail/upload`. Return a marker the caller
    // can detect and switch to the legacy upload path.
    return `local:${key}`;
  }

  async presignedDownloadUrl(key: string, expiresSeconds: number): Promise<string> {
    const expiresAt = Math.floor(Date.now() / 1000) + Math.max(60, expiresSeconds);
    const sig = this.sign(key, expiresAt);
    const params = new URLSearchParams({ exp: String(expiresAt), sig });
    return `${this.publicMountPath}/${encodeURIComponent(key)}?${params.toString()}`;
  }

  async read(key: string): Promise<{ stream: Readable; bytes: number; contentType: string } | null> {
    try {
      const filePath = await storageFilePath(this.root, key, false);
      const file = await fs.promises.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const stat = await file.stat();
        if (!stat.isFile()) throw new Error("invalid_storage_object");
        return { stream: file.createReadStream({ highWaterMark: uploadStreamHighWaterMark }), bytes: stat.size, contentType: "application/octet-stream" };
      } catch (error) { await file.close(); throw error; }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    try {
      const filePath = await storageFilePath(this.root, key, false);
      await fs.promises.unlink(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  /** Verify a signed download URL. Used by the route mounted at
   *  `/api/voicemail/storage/:key`. */
  verifySignature(key: string, expiresAt: number, sig: string): boolean {
    if (!Number.isFinite(expiresAt) || Math.floor(Date.now() / 1000) > expiresAt) return false;
    const expected = this.sign(key, expiresAt);
    if (expected.length !== sig.length) return false;
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
  }

  // ---- internal --------------------------------------------------------

  private resolve(key: string): string {
    // Refuse anything that would escape the root.
    checkedStorageKey(key);
    return path.join(this.root, key);
  }

  private sign(key: string, expiresAt: number): string {
    return crypto
      .createHmac("sha256", this.secret)
      .update(`${key}:${expiresAt}`)
      .digest("hex");
  }
}
