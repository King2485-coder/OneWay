/** SQLite has one writer. A single pooled connection prevents overlapping
 * interactive transactions from locking one another inside Prisma's engine.
 * Never retry a write here: its commit outcome may be unknown to the caller.
 */
export function sqliteConnectionUrl(url: string): string {
  if (!url.startsWith("file:")) return url;
  const separator = url.indexOf("?");
  const path = separator < 0 ? url : url.slice(0, separator);
  const params = new URLSearchParams(separator < 0 ? "" : url.slice(separator + 1));
  params.set("connection_limit", "1");
  return `${path}?${params.toString()}`;
}
