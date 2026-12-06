import crypto from "node:crypto";

const TOKEN_LIFETIME_MS = 25 * 60 * 60 * 1000;
const processFallbackSecret = crypto.randomBytes(32).toString("hex");

function secret(): string {
  return (
    process.env.STORY_MEDIA_SIGNING_SECRET ||
    process.env.JWT_SECRET ||
    processFallbackSecret
  );
}

export interface StoryMediaToken {
  viewerId: string;
  expiresAt: number;
  signature: string;
}

export function issueStoryMediaToken(storyId: string, viewerId: string): StoryMediaToken {
  const expiresAt = Date.now() + TOKEN_LIFETIME_MS;
  return {
    viewerId,
    expiresAt,
    signature: signatureFor(storyId, viewerId, expiresAt),
  };
}

export function verifyStoryMediaToken(
  storyId: string,
  viewerId: string,
  expiresAt: number,
  signature: string
): boolean {
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return false;
  if (!viewerId || !signature) return false;

  const expected = signatureFor(storyId, viewerId, expiresAt);
  const providedBuffer = Buffer.from(signature, "hex");
  const expectedBuffer = Buffer.from(expected, "hex");

  if (providedBuffer.length !== expectedBuffer.length) return false;
  return crypto.timingSafeEqual(providedBuffer, expectedBuffer);
}

function signatureFor(storyId: string, viewerId: string, expiresAt: number): string {
  return crypto
    .createHmac("sha256", secret())
    .update(`${storyId}:${viewerId}:${expiresAt}`)
    .digest("hex");
}
