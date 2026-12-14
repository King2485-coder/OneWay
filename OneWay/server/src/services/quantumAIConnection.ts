import { createHash } from "node:crypto";

type Registration = { url: string; seen: number };
const registrations = new Map<string, Registration>();
const key = (secret: string) => createHash("sha256").update(secret).digest("hex");

/** Only deployment configuration may choose a fixed origin. */
export function validateAIServiceOrigin(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("Invalid AI service origin"); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/" || !url.hostname)
    throw new Error("Invalid AI service origin");
  return url.origin;
}
export function registerQuantumAIOrigin(secret: string, url: string, now = Date.now()): void {
  if (secret.length < 32 || !/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(url)) throw new Error("Invalid AI gateway registration");
  registrations.set(key(secret), { url, seen: now });
}
export function resolveQuantumAIOrigin(secret: string, configuredOrigin?: string, now = Date.now()): string | undefined {
  if (secret.length < 32) return undefined;
  if (configuredOrigin) return validateAIServiceOrigin(configuredOrigin);
  const registration = registrations.get(key(secret));
  return registration && now >= registration.seen && now - registration.seen <= 120_000 ? registration.url : undefined;
}

/** Server worker call only: the account ID comes from a claimed, due burn request. */
export async function purgeRemoteAIWorkspace(userId: string, options: {
  secret?: string; serviceOrigin?: string; request?: typeof fetch; now?: number
} = {}): Promise<void> {
  if (!/^[A-Za-z0-9_:.\-]{1,64}$/.test(userId)) throw new Error("AI workspace cleanup unavailable");
  const secret = options.secret ?? process.env.ONEWAY_AI_GATEWAY_SECRET ?? "";
  const target = resolveQuantumAIOrigin(secret, options.serviceOrigin ?? process.env.ONEWAY_AI_SERVICE_ORIGIN, options.now);
  if (!target) throw new Error("AI workspace cleanup unavailable");
  try {
    const response = await (options.request ?? fetch)(target + "/internal/ai-workspaces/purge", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({ userId }),
    });
    if (response.status !== 204) throw Error();
  } catch { throw new Error("AI workspace cleanup unavailable"); }
}
