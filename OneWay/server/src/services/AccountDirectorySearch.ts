import type {PrismaClient} from "@prisma/client";
import {ghostUsers} from "./AccountVisibility";

type DirectoryClient = Pick<PrismaClient, "user" | "socialBlock" | "oneWayContact" |
  "friendship" | "shopBlockedUser" | "$queryRawUnsafe" | "$executeRawUnsafe">;

/** Account-directory metadata only. Social-profile publication is not required.
 * A known identifier never overrides a block, ghost mode or an inactive account.
 * Failure to load any privacy boundary must fail the entire search closed.
 */
export async function accountDirectorySearchScope(db: DirectoryClient, viewer: string): Promise<string[] | null> {
  const active = await db.user.findFirst({
    where: {id: viewer, accountStatus: "active", loginDisabledAt: null, publicProfileHiddenAt: null},
    select: {id: true},
  });
  if (!active) return null;
  const [hidden, social, contacts, friendships, shops] = await Promise.all([
    ghostUsers(db),
    db.socialBlock.findMany({where: {OR: [{blockerId: viewer}, {blockedId: viewer}]},
      select: {blockerId: true, blockedId: true}}),
    db.oneWayContact.findMany({where: {status: "blocked", OR: [{userId: viewer}, {contactUserId: viewer}]},
      select: {userId: true, contactUserId: true}}),
    db.friendship.findMany({where: {status: "blocked", OR: [{requesterUserId: viewer}, {recipientUserId: viewer}]},
      select: {requesterUserId: true, recipientUserId: true}}),
    db.shopBlockedUser.findMany({where: {OR: [{userId: viewer}, {blockedUserId: viewer}]},
      select: {userId: true, blockedUserId: true}}),
  ]);
  const excluded = new Set([viewer, ...hidden]);
  for (const row of social) excluded.add(row.blockerId === viewer ? row.blockedId : row.blockerId);
  for (const row of contacts) excluded.add(row.userId === viewer ? row.contactUserId : row.userId);
  for (const row of friendships) excluded.add(row.requesterUserId === viewer ? row.recipientUserId : row.requesterUserId);
  for (const row of shops) excluded.add(row.userId === viewer ? row.blockedUserId : row.userId);
  return [...excluded];
}
