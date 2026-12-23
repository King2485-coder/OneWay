import {requireDurablePolicyGuard} from './durable-policy-guard.mjs';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const id = value => {if (typeof value !== 'string' || !UUID.test(value)) throw new Error('Invalid OneWay owner'); return value;};
export class StandardPolicyMutationHeld extends Error {
  constructor() {super('OneWay Standard policy mutation is temporarily held.'); this.status = 503; this.code = 'standard_policy_guard_unavailable';}
}

/** Wrap the EXISTING authorized OneWay transaction callback; this module grants
 * no ownership/contact/business permission. No release gate blocks signout or
 * account safety actions. Same private guard root as the Matrix mediator is
 * mandatory. Caller auth and original business validation remain unchanged. */
export function createGuardedOneWayPolicyMutations({db, guard} = {}) {
  requireDurablePolicyGuard(guard);
  const run = async (owners, work) => {
    let failed;
    const result = await guard.runForOwners(owners.map(id), async () => {
      try {return await work();} catch (error) {failed = error; throw error;}
    });
    if (failed) throw failed;
    if (result.state !== 'COMPLETE') throw new StandardPolicyMutationHeld();
    return result.value;
  };
  const transaction = work => {
    if (typeof db?.$transaction !== 'function') throw new StandardPolicyMutationHeld();
    return db.$transaction(work);
  };
  return Object.freeze({
    accountTransaction: (ownerID, work) => run([ownerID], () => transaction(tx => work(tx))),
    socialPairTransaction: (ownerID, peerID, work) => run([ownerID, peerID], () => transaction(tx => work(tx))),
    contactTransaction: async (ownerID, contactID, work) => {
      id(ownerID); id(contactID);
      const original = await db?.oneWayContact?.findUnique({where: {id: contactID},
        select: {id: true, userId: true, contactUserId: true}});
      if (!original || original.userId !== ownerID) throw new StandardPolicyMutationHeld();
      return run([ownerID, original.contactUserId], () => transaction(async tx => {
        const current = await tx.oneWayContact.findUnique({where: {id: contactID},
          select: {id: true, userId: true, contactUserId: true}});
        if (!current || current.userId !== ownerID || current.contactUserId !== original.contactUserId) throw new StandardPolicyMutationHeld();
        return work(tx, current);
      }));
    },
    friendshipTransaction: async (ownerID, friendshipID, work) => {
      id(ownerID); id(friendshipID);
      const original = await db?.friendship?.findUnique({where: {id: friendshipID},
        select: {id: true, requesterUserId: true, recipientUserId: true}});
      if (!original || ![original.requesterUserId, original.recipientUserId].includes(ownerID)) throw new StandardPolicyMutationHeld();
      return run([original.requesterUserId, original.recipientUserId], () => transaction(async tx => {
        const current = await tx.friendship.findUnique({where: {id: friendshipID},
          select: {id: true, requesterUserId: true, recipientUserId: true}});
        if (!current || current.requesterUserId !== original.requesterUserId || current.recipientUserId !== original.recipientUserId) throw new StandardPolicyMutationHeld();
        return work(tx, current);
      }));
    },
    // Used by the existing trusted background burn/status/session services,
    // not an HTTP endpoint or client-supplied event.
    trustedOwnerWork: (owners, work) => run(owners, work),
  });
}

