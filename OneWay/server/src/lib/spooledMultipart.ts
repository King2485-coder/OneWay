import fs from "node:fs";
import path from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Request, Response, RequestHandler } from "express";
import type multer from "multer";
import type { ObjectStorage } from "./storage/ObjectStorage";
import { retainMultipartCleanup } from "./multipartAdmission";
import { atomicStreamFile, ensureStorageDirectory, uploadStreamHighWaterMark } from "./storage/streamFile";

type UploadedFile = Pick<Express.Multer.File, "path" | "size">;
type SpoolRecord = { directory: string; path: string; size: number; dev: number; ino: number; signal: AbortSignal };
type SpoolState = {
  files: Set<SpoolRecord>; writes: Set<Promise<unknown>>; abort: AbortController;
  parsingSettled: boolean; terminal: boolean; users: number;
  cleanup?: Promise<void>; detach: () => void;
  releaseAdmission?: () => void;
};
const states = new WeakMap<Request, SpoolState>();
const files = new Map<string, SpoolRecord>();
// One admitted request can contain 250 MiB of file bytes. Keep room for that
// spool plus a same-size atomic local copy and 256 MiB of unrelated disk work.
export const spoolDiskReserveBytes = 256 * 1024 * 1024;
export const spoolMaximumRequestFileBytes = 250 * 1024 * 1024;

async function checkSpoolDisk(root: string, beforeWrite: boolean): Promise<void> {
  const disk = await fs.promises.statfs(root, { bigint: true });
  // Linux tmpfs/ramfs charges file contents to RAM, defeating disk spooling.
  const type = BigInt.asUintN(32, disk.type);
  if (type === 0x01021994n || type === 0x858458f6n) throw new Error("upload_spool_requires_disk");
  const needed = BigInt(spoolDiskReserveBytes + spoolMaximumRequestFileBytes * (beforeWrite ? 2 : 1));
  if (disk.bavail * disk.bsize < needed) throw new Error("upload_spool_disk_full");
}

function stateFor(req: Request): SpoolState {
  const state = states.get(req);
  if (!state) throw new Error("Spooled multipart lifecycle required before parsing");
  return state;
}

async function removeFile(record: SpoolRecord, state: SpoolState): Promise<void> {
  await fs.promises.unlink(record.path).catch(error => { if (error.code !== "ENOENT") throw error; });
  await fs.promises.rmdir(record.directory).catch(error => { if (error.code !== "ENOENT") throw error; });
  files.delete(record.path); state.files.delete(record);
}

/** Exposed to admission so releasing a slot can also await final disk cleanup.
 * Never call this while an upload handler is still using its file. */
export async function settleSpooledMultipart(req: Request): Promise<void> {
  const state = states.get(req);
  if (!state) return;
  if (state.cleanup) return state.cleanup;
  state.cleanup = (async () => {
    await Promise.allSettled([...state.writes]);
    await Promise.all([...state.files].map(record => removeFile(record, state)));
    state.detach();
    state.releaseAdmission?.();
  })();
  try { await state.cleanup; }
  catch (error) { state.cleanup = undefined; throw error; }
}

/** Place inside admission: admitMultipart(withSpooledMultipartCleanup(parser)).
 * A failed/aborted parser cannot settle admission before file writes/removals do. */
export function withSpooledMultipartCleanup(parser: RequestHandler): RequestHandler {
  return (req, res, next) => {
    if (states.has(req)) { next(new Error("Duplicate spooled multipart parser")); return; }
    const state: SpoolState = { files: new Set(), writes: new Set(), abort: new AbortController(), parsingSettled: false, terminal: false, users: 0, detach: () => undefined, releaseAdmission: retainMultipartCleanup(req) };
    states.set(req, state);
    const terminal = () => {
      state.terminal = true;
      if (!res.writableFinished) state.abort.abort();
      // Ordinary tracked handlers perform and await this cleanup themselves.
      // A response ended before its handler starts is cleaned here too; the
      // retained admission cleanup hook holds the slot until this settles.
      if (state.parsingSettled && state.users === 0) void settleSpooledMultipart(req).catch(() => undefined);
    };
    state.detach = () => {
      req.removeListener("aborted", terminal); req.removeListener("error", terminal);
      res.removeListener("finish", terminal); res.removeListener("close", terminal);
    };
    req.once("aborted", terminal); req.once("error", terminal);
    res.once("finish", terminal); res.once("close", terminal);
    let called = false;
    const parsed = (error?: unknown) => {
      if (called) return;
      called = true; state.parsingSettled = true;
      if (error || state.terminal || req.aborted || res.destroyed) {
        void settleSpooledMultipart(req).then(() => next(error), cleanupError => next(cleanupError));
      } else next();
    };
    try { parser(req, res, parsed); }
    catch (error) { if (called) throw error; parsed(error); }
  };
}

/** Place inside trackMultipartWork so cleanup is part of its awaited lifetime. */
export function withSpooledMultipartWork<T>(work: (req: Request, res: Response) => Promise<T>) {
  return async (req: Request, res: Response): Promise<T> => {
    const state = stateFor(req); state.users += 1;
    try { state.abort.signal.throwIfAborted(); return await work(req, res); }
    finally {
      state.users -= 1;
      if (state.users === 0) await settleSpooledMultipart(req);
    }
  };
}

export function spooledMultipartSignal(req: Request): AbortSignal { return stateFor(req).abort.signal; }

/** Regular disk under the private data directory, never a public upload path or
 * tmpfs. Each file receives its own unguessable 0700 directory and 0600 file. */
export function spooledMultipartStorage(options: { directory?: string } = {}): multer.StorageEngine {
  return {
    _handleFile(req, file, callback) {
      let state: SpoolState;
      try { state = stateFor(req); } catch (error) { callback(error as Error); return; }
      const operation = (async () => {
        const root = path.resolve(options.directory ?? process.env.ONEWAY_UPLOAD_SPOOL_DIR ?? path.join(process.cwd(), "data", "upload-spool"));
        await ensureStorageDirectory(root, true);
        await checkSpoolDisk(root, true);
        state.abort.signal.throwIfAborted();
        const directory = await fs.promises.mkdtemp(path.join(root, "request-"));
        const filePath = path.join(directory, "payload");
        const record: SpoolRecord = { directory, path: filePath, size: 0, dev: 0, ino: 0, signal: state.abort.signal };
        state.files.add(record); files.set(filePath, record);
        let length = 0;
        let lastSpaceCheck = 0;
        const count = new Transform({ highWaterMark: uploadStreamHighWaterMark, transform(chunk: Buffer, _encoding, done) {
          length += chunk.byteLength;
          if (length - lastSpaceCheck < 8 * 1024 * 1024) { done(null, chunk); return; }
          lastSpaceCheck = length;
          void checkSpoolDisk(root, false).then(() => done(null, chunk), error => done(error));
        } });
        try {
          const output = (await fs.promises.open(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600)).createWriteStream({ highWaterMark: uploadStreamHighWaterMark });
          await pipeline(file.stream, count, output, { signal: state.abort.signal });
          const info = await fs.promises.lstat(filePath);
          if (!info.isFile() || info.isSymbolicLink() || info.size !== length) throw new Error("invalid_upload_spool_file");
          record.size = length; record.dev = info.dev; record.ino = info.ino;
          return { destination: directory, filename: "payload", path: filePath, size: length };
        } catch (error) { await removeFile(record, state); throw error; }
      })();
      state.writes.add(operation);
      const complete = (error?: Error | null, info?: Partial<Express.Multer.File>) => {
        state.writes.delete(operation);
        try { callback(error ?? null, info); }
        catch (failure) {
          state.abort.abort();
          req.destroy(failure as Error);
        }
      };
      void operation.then(info => complete(null, info), error => complete(error));
    },
    _removeFile(req, file, callback) {
      const record = files.get(file.path);
      if (!record) { callback(null); return; }
      void removeFile(record, stateFor(req)).then(() => callback(null), error => callback(error));
    },
  };
}

async function openFile(file: UploadedFile) {
  const record = files.get(file.path);
  if (!record || record.size !== file.size) throw new Error("invalid_upload_spool_file");
  record.signal.throwIfAborted();
  if (await fs.promises.realpath(record.directory) !== record.directory) throw new Error("invalid_upload_spool_directory");
  const handle = await fs.promises.open(record.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.dev !== record.dev || info.ino !== record.ino || info.size !== record.size) throw new Error("invalid_upload_spool_file");
    return { handle, record };
  } catch (error) { await handle.close(); throw error; }
}

export async function readSpooledFilePrefix(file: UploadedFile, maximum = 512): Promise<Buffer> {
  if (!Number.isSafeInteger(maximum) || maximum < 0 || maximum > 64 * 1024) throw new RangeError("Invalid upload prefix bound");
  const { handle, record } = await openFile(file);
  try {
    const result = Buffer.alloc(Math.min(record.size, maximum));
    let offset = 0;
    while (offset < result.length) { const read = await handle.read(result, offset, result.length - offset, offset); if (!read.bytesRead) throw new Error("upload_spool_short_read"); offset += read.bytesRead; }
    return result;
  } finally { await handle.close(); }
}

/** Only legacy bounded encryption/provider transforms use this explicit cap.
 * Large opaque uploads must use open/put/copy below and never enter this path. */
export async function readSpooledFileBuffer(file: UploadedFile, maximum: number): Promise<Buffer> {
  if (!Number.isSafeInteger(maximum) || maximum < 0 || maximum > 32 * 1024 * 1024 || file.size > maximum) throw new RangeError("Upload requires streaming");
  const { handle, record } = await openFile(file);
  try {
    const result = Buffer.allocUnsafe(record.size);
    let offset = 0;
    while (offset < result.length) { record.signal.throwIfAborted(); const read = await handle.read(result, offset, result.length - offset, offset); if (!read.bytesRead) throw new Error("upload_spool_short_read"); offset += read.bytesRead; }
    return result;
  } finally { await handle.close(); }
}

export async function openSpooledFile(file: UploadedFile): Promise<Readable> {
  const { handle, record } = await openFile(file);
  return handle.createReadStream({ highWaterMark: uploadStreamHighWaterMark, signal: record.signal });
}

export async function putSpooledFile(storage: ObjectStorage, key: string, file: UploadedFile, contentType: string, options: { signal?: AbortSignal } = {}) {
  const source = await openSpooledFile(file);
  const record = files.get(file.path)!;
  const signal = options.signal ? AbortSignal.any([record.signal, options.signal]) : record.signal;
  try { return await storage.put(key, source, contentType, { contentLength: file.size, signal }); }
  finally { source.destroy(); }
}

/** The caller supplies a server-generated destination, never an original name. */
export async function copySpooledFile(file: UploadedFile, destination: string, options: { signal?: AbortSignal } = {}): Promise<number> {
  const absolute = path.resolve(destination);
  await ensureStorageDirectory(path.dirname(absolute));
  const source = await openSpooledFile(file);
  const record = files.get(file.path)!;
  const signal = options.signal ? AbortSignal.any([record.signal, options.signal]) : record.signal;
  try { return await atomicStreamFile(absolute, source, { contentLength: file.size, signal }); }
  finally { source.destroy(); }
}
