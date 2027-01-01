import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { approvedContacts, communicationBlocked, ghostMode } from "./AccountVisibility";

type DB = PrismaClient | Prisma.TransactionClient;
export type ProfileMode = "personal" | "business" | "both";
export type ProfilePreferences = {
  mode: ProfileMode;
  showBusinessOnPersonal: boolean;
  showPersonalOnBusiness: boolean;
};
export type BusinessProfileInput = {
  handle: string; displayName: string; bio: string; industry: string; discoverable: boolean;
};
type BusinessRow = BusinessProfileInput & { userId: string };
export const profilePreferencesKey = "account.profiles";
const active = { accountStatus: "active", publicProfileHiddenAt: null };
const modes = new Set(["personal", "business", "both"]);

function parsePreferences(value: string): ProfilePreferences {
  const p = JSON.parse(value);
  if (!p || !modes.has(p.mode) || typeof p.showBusinessOnPersonal !== "boolean" || typeof p.showPersonalOnBusiness !== "boolean") {
    throw new Error("invalid_saved_profile_preferences");
  }
  return { mode: p.mode, showBusinessOnPersonal: p.showBusinessOnPersonal, showPersonalOnBusiness: p.showPersonalOnBusiness };
}

/** Missing settings preserve legacy profiles; malformed saved settings fail closed. */
export async function profilePreferences(db: DB, userId: string): Promise<ProfilePreferences> {
  const rows = await db.$queryRawUnsafe<{ value: string }[]>(`SELECT "value" FROM "PrivacySetting" WHERE "userId"=? AND "key"=? LIMIT 1`, userId, profilePreferencesKey);
  if (rows[0]) return parsePreferences(rows[0].value);
  // Reading the old business setup can auto-create an empty row. Only meaningful
  // existing business identity is evidence of legacy business use.
  const legacyTable = await db.$queryRawUnsafe<{ name: string }[]>(`SELECT "name" FROM sqlite_master WHERE "type"='table' AND "name"='BusinessPresence' LIMIT 1`);
  const businesses = legacyTable.length
    ? await db.$queryRawUnsafe<{ businessName: string }[]>(`SELECT "businessName" FROM "BusinessPresence" WHERE "userId"=? LIMIT 1`, userId)
    : [];
  const personal = await db.socialProfile.findUnique({ where: { userId }, select: { userId: true } });
  const business = Boolean(businesses[0]?.businessName?.trim());
  return { mode: business ? (personal ? "both" : "business") : "personal", showBusinessOnPersonal: false, showPersonalOnBusiness: false };
}

export async function updateProfilePreferences(db: PrismaClient, userId: string, patch: Partial<ProfilePreferences>) {
  return db.$transaction(async tx => {
    const next = { ...await profilePreferences(tx, userId), ...patch };
    await tx.$executeRawUnsafe(`INSERT INTO "PrivacySetting" ("id","userId","key","value","updatedAt") VALUES (?,?,?,?,CURRENT_TIMESTAMP) ON CONFLICT("userId","key") DO UPDATE SET "value"=excluded."value","updatedAt"=CURRENT_TIMESTAMP`, randomUUID(), userId, profilePreferencesKey, JSON.stringify(next));
    return next;
  });
}

/** Used by every social read path, including media/feed/direct lookups. */
export async function disabledPersonalProfiles(db: DB): Promise<string[]> {
  const rows = await db.$queryRawUnsafe<{ userId: string; value: string }[]>(`SELECT "userId","value" FROM "PrivacySetting" WHERE "key"=?`, profilePreferencesKey);
  return rows.filter(row => {
    try { return parsePreferences(row.value).mode === "business"; }
    catch { return true; }
  }).map(row => row.userId);
}

// Additive schema fallback follows existing BusinessPresence initialization.
// There is no record creation on GET and no dependency on a generated client.
export async function ensureAccountBusinessProfileTable(db: DB) {
  await db.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "AccountBusinessProfile" (
    "userId" TEXT NOT NULL PRIMARY KEY REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "handle" TEXT NOT NULL, "displayName" TEXT NOT NULL, "bio" TEXT NOT NULL DEFAULT '',
    "industry" TEXT NOT NULL DEFAULT '', "discoverable" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL)`);
  await db.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "AccountBusinessProfile_handle_key" ON "AccountBusinessProfile"("handle")`);
}

async function businessRow(db: DB, userId: string): Promise<BusinessRow | null> {
  await ensureAccountBusinessProfileTable(db);
  const rows = await db.$queryRawUnsafe<BusinessRow[]>(`SELECT "userId","handle","displayName","bio","industry","discoverable" FROM "AccountBusinessProfile" WHERE "userId"=? LIMIT 1`, userId);
  return rows[0] ? { ...rows[0], discoverable: Boolean(rows[0].discoverable) } : null;
}

export async function saveAccountBusinessProfile(db: PrismaClient, userId: string, data: BusinessProfileInput) {
  await ensureAccountBusinessProfileTable(db);
  await db.$executeRawUnsafe(`INSERT INTO "AccountBusinessProfile" ("userId","handle","displayName","bio","industry","discoverable","updatedAt") VALUES (?,?,?,?,?,?,CURRENT_TIMESTAMP) ON CONFLICT("userId") DO UPDATE SET "handle"=excluded."handle","displayName"=excluded."displayName","bio"=excluded."bio","industry"=excluded."industry","discoverable"=excluded."discoverable","updatedAt"=CURRENT_TIMESTAMP`, userId, data.handle, data.displayName, data.bio, data.industry, data.discoverable);
  return accountBusinessProfile(db, userId, userId);
}

/** Mirrors social's existing ghost/contact/discovery boundary. Blocks always win. */
async function eligible(db: DB, owner: string, viewer: string, discoverable: boolean): Promise<boolean> {
  if (!await db.user.findFirst({ where: { id: owner, ...active }, select: { id: true } })) return false;
  if (owner === viewer) return true;
  if (await communicationBlocked(db, owner, viewer)) return false;
  if (await ghostMode(db, owner)) return (await approvedContacts(db, viewer)).includes(owner);
  return discoverable;
}

export async function linkedBusinessProfile(db: DB, owner: string, viewer: string) {
  const prefs = await profilePreferences(db, owner);
  if (prefs.mode !== "both" || !prefs.showBusinessOnPersonal) return null;
  const business = await businessRow(db, owner);
  if (!business || !await eligible(db, owner, viewer, business.discoverable)) return null;
  return { handle: business.handle, displayName: business.displayName };
}

export async function accountBusinessProfile(db: DB, owner: string, viewer: string) {
  const business = await businessRow(db, owner);
  if (!business) return null;
  const prefs = await profilePreferences(db, owner);
  if (owner !== viewer && prefs.mode === "personal") return null;
  if (!await eligible(db, owner, viewer, business.discoverable)) return null;
  let linkedPersonalProfile: { userId: string; handle: string; displayName: string } | null = null;
  if (prefs.mode === "both" && prefs.showPersonalOnBusiness) {
    const personal = await db.socialProfile.findUnique({ where: { userId: owner } });
    if (personal && await eligible(db, owner, viewer, personal.discoverable)) {
      linkedPersonalProfile = { userId: owner, handle: personal.handle, displayName: personal.displayName };
    }
  }
  return { ...business, isMe: owner === viewer, linkedPersonalProfile };
}

export async function businessProfileByHandle(db: DB, handle: string, viewer: string) {
  await ensureAccountBusinessProfileTable(db);
  const rows = await db.$queryRawUnsafe<{ userId: string }[]>(`SELECT "userId" FROM "AccountBusinessProfile" WHERE "handle"=? LIMIT 1`, handle);
  return rows[0] ? accountBusinessProfile(db, rows[0].userId, viewer) : null;
}

/** Explicit discovery opt-in only; exact private links do not imply discovery. */
export async function findBusinessProfiles(db: DB, query: string, viewer: string) {
  if (query.length < 2) return [];
  await ensureAccountBusinessProfileTable(db);
  // Escape LIKE metacharacters; a user query is always a literal substring.
  const pattern = "%" + query.toLowerCase().replace(/[\\%_]/g, "\\$&") + "%";
  const rows = await db.$queryRawUnsafe<BusinessRow[]>(`SELECT "userId","handle","displayName","bio","industry","discoverable" FROM "AccountBusinessProfile" WHERE "discoverable"=true AND (LOWER("handle") LIKE ? ESCAPE '\\' OR LOWER("displayName") LIKE ? ESCAPE '\\') ORDER BY "handle" LIMIT 100`, pattern, pattern);
  const profiles = [];
  for (const row of rows) {
    if (await ghostMode(db, row.userId)) continue;
    const prefs = await profilePreferences(db, row.userId);
    if (prefs.mode === "personal") continue;
    const profile = await accountBusinessProfile(db, row.userId, viewer);
    if (profile) profiles.push(profile);
    if (profiles.length === 20) break;
  }
  return profiles;
}

export async function ownerProfiles(db: DB, owner: string) {
  return { ...await profilePreferences(db, owner), businessProfile: await accountBusinessProfile(db, owner, owner) };
}
