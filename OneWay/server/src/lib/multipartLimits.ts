import type multer from "multer";

/** First-party uploads use flat fields; preserve each route's tighter bounds. */
export function boundedMultipartLimits<T extends NonNullable<multer.Options["limits"]>>(limits: T) {
  if (!limits || typeof limits !== "object" || Array.isArray(limits)) {
    throw new TypeError("Multipart limits must be an object");
  }
  for (const value of Object.values(limits)) {
    if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)) {
      throw new RangeError("Multipart limits must be finite nonnegative integers");
    }
  }
  const files = limits.files ?? 1;
  const fields = limits.fields ?? 100;
  const parts = limits.parts ?? files + fields + 1;
  if (!Number.isSafeInteger(parts)) throw new RangeError("Multipart part count is too large");
  if (limits.fileSize === undefined) throw new RangeError("Multipart file size must be bounded");
  return {
    ...limits,
    fileSize: limits.fileSize,
    fieldSize: limits.fieldSize ?? 1024 * 1024,
    fieldNameSize: limits.fieldNameSize ?? 100,
    headerPairs: limits.headerPairs ?? 2000,
    files,
    fields,
    parts,
    // Numeric bracket indices are not part of these first-party upload APIs.
    fieldArrayIndexLimit: 0 as const,
    fieldNestingDepth: 0 as const,
  };
}
