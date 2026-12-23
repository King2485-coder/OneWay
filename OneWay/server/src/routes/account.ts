import type { StandardMutationBridge } from "../services/standard181/policy/mutation-contract";
// Awaited original handlers only; no business/crypto rule is replaced.
const { installStandardMutationRouteGuards } = require("../services/standard181/policy/oneway-mutation-bridge.mjs");
import express from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { prisma } from "../lib/db";
import { logger } from "../lib/logger";
import { authMiddleware, type AuthenticatedRequest } from "../middleware/auth";
import { ensureUserRecord } from "../services/identity";
import { recordAuditEventSafe } from "../services/audit/AuditEventService";
import {
  BURN_CONFIRMATION,
  BURN_STATUS_RECEIPT_EVENT,
  BURN_SUBSYSTEMS,
  buildAccountExport,
  buildBurnSummary,
  createRecoveryToken,
  createBurnStatusReceipt,
  executeBurnRequest,
  hashRecoveryToken,
  verifyBurnStatusReceipt,
} from "../services/OneWayBurnService";

const resetProfileSchema = z.object({
  deleteImportedContacts: z.boolean().optional(),
});

const burnRequestSchema = z.object({
  password: z.string().min(1).max(256),
  confirmation: z.literal(BURN_CONFIRMATION),
  recoveryHours: z.union([z.literal(0), z.literal(24), z.literal(168), z.literal(720)]).default(168),
  exportRequested: z.boolean().default(false),
  ownedResourceAction: z.literal("delete"),
  phoneNumbersAcknowledged: z.boolean().default(false),
});

const recoverySchema = z.object({ recoveryToken: z.string().min(32).max(256) });

class BurnRequestConflict extends Error {}
class BurnCancellationConflict extends Error {}

export function accountRouter(options: { standardMutations?: StandardMutationBridge } = {}): express.Router {
  const router = express.Router();

  // A separate, expiring, read-only capability survives account deletion. No
  // query tokens, account JWTs, recovery authority, PII or subsystem details.
  router.get("/burn/status/:requestId", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.vary("Authorization");
    const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.header("Authorization") ?? "");
    if (!bearer || Object.keys(req.query).length || !z.string().uuid().safeParse(req.params.requestId).success) {
      res.status(401).json({ error: "burn_status_unavailable" });
      return;
    }
    try {
      const request = await prisma.accountBurnRequest.findUnique({
        where: { id: req.params.requestId },
        select: { id: true, userId: true, status: true, scheduledFor: true, completedAt: true, legalHoldStatus: true,
          auditLog: { where: { event: BURN_STATUS_RECEIPT_EVENT }, take: 2, select: { detailsJson: true } } },
      });
      const receipt = request?.auditLog.length === 1
        ? verifyBurnStatusReceipt(bearer[1], request.auditLog[0].detailsJson, request.userId, request.scheduledFor) : null;
      if (!request || !receipt) {
        res.status(404).json({ error: "burn_status_unavailable" });
        return;
      }
      const completedAt = request.completedAt;
      const held = request.legalHoldStatus !== "none" || (process.env.ONEWAY_BURN_LEGAL_HOLD_USER_IDS ?? "")
        .split(",").some(id => id.trim() === request.userId);
      const completed = completedAt !== null && Number.isFinite(completedAt.getTime()) &&
        completedAt.getTime() >= request.scheduledFor.getTime() && completedAt.getTime() <= Date.now();
      res.json({ version: 1, requestId: request.id, ownerBinding: receipt.ownerBinding, status: request.status,
        completedAt, scheduledFor: request.scheduledFor,
        localErasureEligible: request.status === "completed" && completed && !held });
    } catch {
      res.status(503).json({ error: "burn_status_unavailable" });
    }
  });

  router.get("/burn/recovery/:requestId", async (req, res) => {
    const token = String(req.query.token ?? "");
    const request = await prisma.accountBurnRequest.findUnique({
      where: { id: req.params.requestId },
      include: { steps: { orderBy: { subsystem: "asc" } }, retentionRecords: true },
    });
    if (!request?.recoveryTokenHash || hashRecoveryToken(token) !== request.recoveryTokenHash) {
      res.status(404).json({ error: "burn_request_not_found" });
      return;
    }
    res.json({ request: publicBurnRequest(request) });
  });

  router.post("/burn/recovery/:requestId/cancel", async (req, res) => {
    const parsed = recoverySchema.safeParse(req.body ?? {});
    const request = parsed.success ? await prisma.accountBurnRequest.findUnique({ where: { id: req.params.requestId } }) : null;
    if (!request?.recoveryTokenHash || !parsed.success || hashRecoveryToken(parsed.data.recoveryToken) !== request.recoveryTokenHash) {
      res.status(404).json({ error: "burn_request_not_found" });
      return;
    }
    const cancelTransaction = () => prisma.$transaction(async (tx) => {
      const claimed = await tx.accountBurnRequest.updateMany({
        where: { id: request.id, userId: request.userId, status: "cooling_off",
          recoveryTokenHash: request.recoveryTokenHash, scheduledFor: { gt: new Date() } },
        data: { status: "cancelled", cancelledAt: new Date(), recoveryTokenHash: null },
      });
      if (claimed.count !== 1) throw new BurnCancellationConflict();
      // Older deployments could create duplicate requests. Never restore an
      // account while another nonterminal request can still act on it.
      if (await tx.accountBurnRequest.findFirst({
        where: { userId: request.userId, id: { not: request.id }, status: { notIn: ["completed", "cancelled"] } },
      })) throw new BurnCancellationConflict();
      const restored = await tx.user.updateMany({ where: { id: request.userId, accountStatus: "burn_pending" },
        data: { accountStatus: "active", loginDisabledAt: null, publicProfileHiddenAt: null } });
      if (restored.count !== 1) throw new BurnCancellationConflict();
      await tx.accountBurnStep.updateMany({ where: { burnRequestId: request.id, status: "pending" }, data: { status: "cancelled" } });
      await tx.accountBurnAuditLog.create({ data: { burnRequestId: request.id, event: "burn.cancelled_by_recovery_token" } });
      return true;
    });
    const cancelled = await (options.standardMutations
      ? options.standardMutations.withOwners([request.userId], cancelTransaction)
      : cancelTransaction()).catch((error) => {
      if (error instanceof BurnCancellationConflict) return false;
      res.status(503).json({ error: "burn_cancellation_unavailable" });
      return false;
    });
    if (!cancelled) {
      if (!res.headersSent) res.status(409).json({ error: "burn_no_longer_cancellable",
        message: "This request cannot safely restore the account. Refresh its status or contact support@oneway.is." });
      return;
    }
    res.json({ ok: true, status: "cancelled" });
  });

  router.use(authMiddleware);
  if (options.standardMutations) installStandardMutationRouteGuards(router, options.standardMutations);

  router.get("/profile-status", async (req, res) => {
    const userId = (req as AuthenticatedRequest).userId;
    await ensureUserRecord(userId);

    const [identity, freeNumbers] = await Promise.all([
      prisma.oneWayIdentity.findUnique({
        where: { userId },
        select: { displayName: true, onewayId: true, emailAlias: true },
      }),
      prisma.userNumber.count({
        where: { userId, isPaid: false },
      }),
    ]);

    const hasDisplayName = Boolean(identity?.displayName?.trim());
    const hasOneWayId = Boolean(identity?.onewayId?.trim());
    const hasEmailAlias = Boolean(identity?.emailAlias?.trim());
    const hasIdentity = hasDisplayName && hasOneWayId && hasEmailAlias;
    const hasNumber = freeNumbers >= 1;
    const hasTwoFreeNumbers = freeNumbers >= 2;

    res.json({
      complete: hasIdentity && hasNumber,
      hasIdentity,
      hasNumber,
      hasTwoFreeNumbers,
      hasDisplayName,
      hasOneWayId,
      hasEmailAlias,
    });
  });

  router.post("/reset-profile", async (req, res) => {
    const userId = (req as AuthenticatedRequest).userId;
    await ensureUserRecord(userId);

    const parsed = resetProfileSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", issues: parsed.error.issues });
      return;
    }

    await prisma.$transaction([
      prisma.userNumber.deleteMany({ where: { userId } }),
      prisma.oneWayIdentity.deleteMany({ where: { userId } }),
    ]);

    res.status(204).end();
  });

  router.get("/burn/summary", async (req, res) => {
    const userId = (req as AuthenticatedRequest).userId;
    await ensureUserRecord(userId);
    res.json({ summary: await buildBurnSummary(prisma, userId), confirmationPhrase: BURN_CONFIRMATION, recommendedRecoveryHours: 168 });
  });

  router.get("/burn/export", async (req, res) => {
    const userId = (req as AuthenticatedRequest).userId;
    const payload = await buildAccountExport(prisma, userId);
    res.setHeader("Content-Disposition", `attachment; filename="oneway-export-${new Date().toISOString().slice(0, 10)}.json"`);
    res.json(payload);
  });

  router.post("/burn/request", async (req, res) => {
    const userId = (req as AuthenticatedRequest).userId;
    const parsed = burnRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_burn_request", issues: parsed.error.issues });
      return;
    }
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { passwordHash: true, accountStatus: true } });
    if (!user?.passwordHash || user.accountStatus !== "active" || !(await bcrypt.compare(parsed.data.password, user.passwordHash))) {
      res.status(401).json({ error: "authentication_failed" });
      return;
    }
    const existing = await prisma.accountBurnRequest.findFirst({
      where: { userId, status: { notIn: ["completed", "cancelled"] } },
      orderBy: { requestedAt: "desc" },
    });
    if (existing) {
      res.status(409).json({ error: "burn_already_requested" });
      return;
    }
    const phoneNumberCount = await prisma.userNumber.count({ where: { userId } });
    if (phoneNumberCount > 0 && !parsed.data.phoneNumbersAcknowledged) {
      res.status(409).json({
        error: "phone_number_release_not_acknowledged",
        message: "Port any number you need first, then explicitly acknowledge that remaining OneWay-managed numbers will be released.",
      });
      return;
    }

    const now = new Date();
    const scheduledFor = new Date(now.getTime() + parsed.data.recoveryHours * 3_600_000);
    const recovery = createRecoveryToken();
    const statusReceipt = createBurnStatusReceipt(userId, scheduledFor);
    const request = await prisma.$transaction(async (tx) => {
      // Claim the account before creating a request. The password may have
      // changed since bcrypt, and two fresh requests may have passed the reads
      // above. This write and request creation must commit or roll back together.
      const claimed = await tx.user.updateMany({
        where: { id: userId, accountStatus: "active", loginDisabledAt: null, passwordHash: user.passwordHash },
        data: { accountStatus: "burn_pending", loginDisabledAt: now, publicProfileHiddenAt: now },
      });
      if (claimed.count !== 1) throw new BurnRequestConflict();
      if (await tx.accountBurnRequest.findFirst({
        where: { userId, status: { notIn: ["completed", "cancelled"] } },
      })) throw new BurnRequestConflict();
      const created = await tx.accountBurnRequest.create({
        data: {
          userId,
          status: parsed.data.recoveryHours === 0 ? "scheduled" : "cooling_off",
          scheduledFor,
          authenticationMethod: "password",
          immediateBurn: parsed.data.recoveryHours === 0,
          exportRequested: parsed.data.exportRequested,
          recoveryTokenHash: parsed.data.recoveryHours === 0 ? null : recovery.hash,
          steps: { create: BURN_SUBSYSTEMS.map((subsystem) => ({ subsystem })) },
          exports: parsed.data.exportRequested ? { create: { status: "available_via_authenticated_export" } } : undefined,
          auditLog: { create: [
            { event: "burn.requested", detailsJson: JSON.stringify({ recoveryHours: parsed.data.recoveryHours, ownedResourceAction: parsed.data.ownedResourceAction }) },
            { event: BURN_STATUS_RECEIPT_EVENT, detailsJson: JSON.stringify(statusReceipt.details) },
          ] },
        },
        include: { steps: true },
      });
      await tx.pushToken.deleteMany({ where: { userId } });
      await tx.alertPushToken.deleteMany({ where: { userId } });
      return created;
    }).catch((error) => {
      if (error instanceof BurnRequestConflict) return null;
      res.status(503).json({ error: "burn_request_unavailable" });
      return null;
    });
    if (!request) {
      if (!res.headersSent) res.status(409).json({ error: "burn_already_requested" });
      return;
    }

    res.status(202).json({
      request: publicBurnRequest(request),
      recoveryToken: parsed.data.recoveryHours === 0 ? null : recovery.token,
      statusReceiptVersion: 1,
      statusToken: statusReceipt.token,
      statusTokenExpiresAt: statusReceipt.expiresAt,
      message: parsed.data.recoveryHours === 0
        ? "Permanent deletion has been scheduled and recovery may not be possible."
        : "The account is disabled and hidden during the recovery window. Keep the recovery token to cancel.",
    });
    if (parsed.data.recoveryHours === 0) setImmediate(() => {
      const execution = executeBurnRequest(prisma, request.id, { standardMutations: options.standardMutations });
      if (options.standardMutations?.mode === "configured") {
        // The response schedules deletion; it never claims this detached attempt
        // completed. No retry/fallback is added; the existing worker owns jobs.
        void execution.catch(() => logger.warn(
          { code: "standard_deferred_burn_unavailable" },
          "[burn] deferred execution did not complete",
        ));
      }
    });
  });

  router.delete("/", async (req, res) => {
    res.status(410).json({ error: "burn_flow_required", message: "Use the authenticated multi-step Burn My OneWay Account flow." });
    return;
    const userId = (req as AuthenticatedRequest).userId;
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!user) {
      res.status(204).end();
      return;
    }

    // Preserve only a redacted, non-reversible compliance event. The audit
    // service shortens actor identifiers before persisting them.
    await recordAuditEventSafe(prisma, {
      actorId: userId,
      actorType: "user",
      action: "account.deletion.requested",
      resourceType: "account",
    });

    await prisma.$transaction(async (tx) => {
      // Remove user-authored data that isn't connected to User with a Prisma
      // cascade relation. User-owned records with cascade relations are
      // removed by the final user.delete call below.
      await tx.communityMessage.deleteMany({ where: { senderId: userId } });
      await tx.communityMember.deleteMany({ where: { userId } });
      await tx.community.deleteMany({ where: { ownerId: userId } });

      await tx.shopConversation.deleteMany({
        where: { OR: [{ buyerId: userId }, { sellerId: userId }] },
      });
      await tx.shopMessage.deleteMany({
        where: { OR: [{ senderId: userId }, { recipientId: userId }] },
      });
      await tx.shopConversationRead.deleteMany({ where: { userId } });
      await tx.shopBlockedUser.deleteMany({
        where: { OR: [{ userId }, { blockedUserId: userId }] },
      });
      await tx.shopMessageSettings.deleteMany({ where: { userId } });

      await tx.directChirpRequest.deleteMany({
        where: { OR: [{ senderUserId: userId }, { recipientUserId: userId }] },
      });
      await tx.chirpTrustPermission.deleteMany({
        where: { OR: [{ ownerUserId: userId }, { permittedUserId: userId }] },
      });
      await tx.oneWayContact.deleteMany({
        where: { OR: [{ userId }, { contactUserId: userId }] },
      });
      await tx.friendship.deleteMany({
        where: { OR: [{ requesterUserId: userId }, { recipientUserId: userId }] },
      });
      await tx.walkieFavorite.deleteMany({
        where: { OR: [{ userId }, { contactUserId: userId }] },
      });

      await tx.callSession.deleteMany({
        where: { OR: [{ callerUserId: userId }, { calleeUserId: userId }] },
      });
      await tx.oneWayNetworkEvent.deleteMany({ where: { userId } });
      await tx.messageReceipt.deleteMany({ where: { userId } });
      await tx.message.deleteMany({ where: { senderId: userId } });
      await tx.conversationParticipant.deleteMany({ where: { userId } });

      await tx.productImage.deleteMany({ where: { sellerId: userId } });
      await tx.order.updateMany({ where: { sellerId: userId }, data: { sellerId: null } });
      await tx.storeOrderRequest.updateMany({
        where: { buyerWalletUserId: userId },
        data: { buyerWalletUserId: null },
      });
      await tx.storeOrderRequest.updateMany({
        where: { sellerWalletUserId: userId },
        data: { sellerWalletUserId: null },
      });
      await tx.ledgerAccount.updateMany({ where: { userId }, data: { userId: null } });
      await tx.auditEvent.updateMany({ where: { actorId: userId }, data: { actorId: null } });

      await tx.user.delete({ where: { id: userId } });

      const emptyConversations = await tx.conversation.findMany({
        where: { participants: { none: {} } },
        select: { id: true },
      });
      if (emptyConversations.length > 0) {
        await tx.conversation.deleteMany({
          where: { id: { in: emptyConversations.map((conversation) => conversation.id) } },
        });
      }
    });

    res.status(204).end();
  });

  return router;
}

function publicBurnRequest(request: any) {
  return {
    id: request.id,
    status: request.status,
    requestedAt: request.requestedAt,
    scheduledFor: request.scheduledFor,
    immediateBurn: request.immediateBurn,
    exportRequested: request.exportRequested,
    completedAt: request.completedAt,
    cancelledAt: request.cancelledAt,
    failureSummary: request.failureSummary,
    legalHoldStatus: request.legalHoldStatus,
    backupDeletionScheduledFor: request.backupDeletionScheduledFor,
    steps: request.steps ?? [],
    retentionRecords: request.retentionRecords ?? [],
  };
}
