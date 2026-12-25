import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ObjectPutOptions } from "./ObjectStorage";

export const uploadStreamHighWaterMark = 64 * 1024;

export function validatePutOptions(options: ObjectPutOptions = {}): void {
  if (options.contentLength !== undefined && (!Number.isSafeInteger(options.contentLength) || options.contentLength < 0)) {
    throw new RangeError("Invalid object content length");
  }
  options.signal?.throwIfAborted();
}

/** The storage root is controlled by this process, never by an upload name. */
export async function ensureStorageDirectory(directory: string, privateRoot = false): Promise<void> {
  const absolute = path.resolve(directory);
  await fs.promises.mkdir(absolute, { recursive: true, mode: 0o700 });
  const real = await fs.promises.realpath(absolute);
  const info = await fs.promises.lstat(absolute);
  if (real !== absolute || !info.isDirectory() || info.isSymbolicLink()) throw new Error("invalid_storage_directory");
  if (privateRoot && ((info.mode & 0o077) !== 0 || (typeof process.getuid === "function" && info.uid !== process.getuid()))) {
    throw new Error("unsafe_upload_spool_directory");
  }
}

export function checkedStorageKey(key: string): string[] {
  const components = key.split("/");
  if (!key || key.includes("\\") || key.includes("\0") || components.some(part => !part || part === "." || part === "..")) {
    throw new Error("invalid_key");
  }
  return components;
}

/** Check each parent so an existing symlink cannot redirect a storage write. */
export async function storageFilePath(root: string, key: string, createParents: boolean): Promise<string> {
  const components = checkedStorageKey(key);
  await ensureStorageDirectory(root);
  let parent = path.resolve(root);
  for (const component of components.slice(0, -1)) {
    parent = path.join(parent, component);
    if (createParents) await fs.promises.mkdir(parent, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
    const info = await fs.promises.lstat(parent);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("invalid_storage_directory");
  }
  return path.join(parent, components[components.length - 1]);
}

/** A same-directory, exclusive temporary file makes the final rename atomic.
 * Source/read/write errors and cancellation remove only this operation's file. */
export async function atomicStreamFile(destination: string, body: Buffer | Readable, options: ObjectPutOptions = {}): Promise<number> {
  validatePutOptions(options);
  const temporary = path.join(path.dirname(destination), `.oneway-upload-${randomUUID()}`);
  let bytes = 0;
  const counter = new Transform({
    highWaterMark: uploadStreamHighWaterMark,
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.byteLength;
      if (options.contentLength !== undefined && bytes > options.contentLength) { done(new Error("object_length_mismatch")); return; }
      done(null, chunk);
    },
  });
  const source = Buffer.isBuffer(body) ? Readable.from([body]) : body;
  const output = (await fs.promises.open(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600)).createWriteStream({ highWaterMark: uploadStreamHighWaterMark });
  try {
    await pipeline(source, counter, output, { signal: options.signal });
    if (options.contentLength !== undefined && bytes !== options.contentLength) throw new Error("object_length_mismatch");
    options.signal?.throwIfAborted();
    // Resolve parent again immediately before commit; never follow a final
    // symlink (rename replaces that directory entry rather than dereferencing).
    if (await fs.promises.realpath(path.dirname(destination)) !== path.dirname(destination)) throw new Error("invalid_storage_directory");
    await fs.promises.rename(temporary, destination);
    return bytes;
  } finally {
    await fs.promises.unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; });
  }
}
