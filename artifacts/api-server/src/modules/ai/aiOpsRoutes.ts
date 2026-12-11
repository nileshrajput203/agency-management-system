import { Router } from "express";
import { db } from "@workspace/db";
import {
  aiActionBatchesTable,
  aiActionBatchItemsTable,
  aiConversationsTable,
  aiEmployeeProfilesTable,
  aiMemoryTable,
  aiMessagesTable,
  aiSettingsTable,
  auditLogsTable,
  usersTable,
} from "@workspace/db/schema";
import { desc, eq, ilike, or } from "drizzle-orm";
import { asyncHandler } from "../../lib/asyncHandler";
import { createError } from "../../middleware/errorHandler";
import { isManagerRole } from "../../middleware/auth";
import { checkOllamaHealth, getAiSettings } from "./aiProvider";
import {
  approveAndExecuteBatch,
  processAiConversationMessage,
  rollbackBatchExecution,
} from "./aiOrchestrator";
import { recomputeEmployeeIntelligenceProfiles } from "./employeeIntelligenceService";

const router = Router();

function assertAiManager(req: any) {
  const sysRole = String(req.userSystemRole || "").toUpperCase();
  const roleText = String(req.userRoleText || "").toUpperCase();
  const allowed =
    sysRole === "SUPER_ADMIN" ||
    sysRole === "ADMIN" ||
    isManagerRole(sysRole) ||
    isManagerRole(roleText);
  if (!allowed) {
    throw createError("Forbidden: AI Command Centre & Batch Approvals require Manager or Owner authority.", 403);
  }
}

router.get(
  "/status",
  asyncHandler(async (_req, res) => {
    const [ollama, settings, pendingBatches, profiles] = await Promise.all([
      checkOllamaHealth(),
      getAiSettings(),
      db.select().from(aiActionBatchesTable).where(eq(aiActionBatchesTable.status, "PENDING_APPROVAL")),
      db.select().from(aiEmployeeProfilesTable),
    ]);
    res.json({
      ollama,
      settings,
      pendingBatchesCount: pendingBatches.length,
      profilesCount: profiles.length,
      telegramBotConfigured: Boolean(process.env.TELEGRAM_BOT_TOKEN),
    });
  })
);

router.patch(
  "/settings",
  asyncHandler(async (req: any, res) => {
    assertAiManager(req);
    const {
      killSwitchEnabled,
      shadowModeEnabled,
      activeModel,
      fastModel,
      weightStyle,
      weightWorkload,
      weightQuality,
      weightReliability,
      weightFamiliarity,
    } = req.body || {};

    const updates: any = { updatedAt: new Date(), updatedBy: req.userId || null };
    if (killSwitchEnabled !== undefined) updates.killSwitchEnabled = Boolean(killSwitchEnabled);
    if (shadowModeEnabled !== undefined) updates.shadowModeEnabled = Boolean(shadowModeEnabled);
    if (activeModel !== undefined) updates.activeModel = String(activeModel);
    if (fastModel !== undefined) updates.fastModel = String(fastModel);
    if (weightStyle !== undefined) updates.weightStyle = Number(weightStyle);
    if (weightWorkload !== undefined) updates.weightWorkload = Number(weightWorkload);
    if (weightQuality !== undefined) updates.weightQuality = Number(weightQuality);
    if (weightReliability !== undefined) updates.weightReliability = Number(weightReliability);
    if (weightFamiliarity !== undefined) updates.weightFamiliarity = Number(weightFamiliarity);

    const [updated] = await db
      .insert(aiSettingsTable)
      .values({ id: "default", ...updates })
      .onConflictDoUpdate({ target: aiSettingsTable.id, set: updates })
      .returning();

    await db.insert(auditLogsTable).values({
      id: crypto.randomUUID(),
      adminUserId: req.userId || "system",
      targetUserId: req.userId || "system",
      action: "AI_SETTINGS_UPDATED",
      details: JSON.stringify(updates),
    }).catch(() => {});

    res.json(updated);
  })
);

router.post(
  "/chat",
  asyncHandler(async (req: any, res) => {
    assertAiManager(req);
    const { message, conversationId } = req.body || {};
    if (!message || String(message).trim().length === 0) {
      throw createError("Message is required", 400);
    }

    const result = await processAiConversationMessage({
      channel: "DASHBOARD",
      userId: req.userId,
      userRole: req.userSystemRole || req.userRole || "MANAGER",
      message: String(message).trim(),
      conversationId: conversationId || null,
    });
    res.json(result);
  })
);

router.get(
  "/conversations/:id/messages",
  asyncHandler(async (req: any, res) => {
    assertAiManager(req);
    const msgs = await db
      .select()
      .from(aiMessagesTable)
      .where(eq(aiMessagesTable.conversationId, String(req.params.id)))
      .orderBy(aiMessagesTable.createdAt);
    res.json(msgs);
  })
);

router.get(
  "/batches",
  asyncHandler(async (req: any, res) => {
    assertAiManager(req);
    const batches = await db
      .select()
      .from(aiActionBatchesTable)
      .orderBy(desc(aiActionBatchesTable.createdAt))
      .limit(40);
    const allItems = await db.select().from(aiActionBatchItemsTable);
    const users = await db.select({ id: usersTable.id, name: usersTable.name }).from(usersTable);
    const userMap = new Map(users.map((u) => [u.id, u.name]));

    res.json(
      batches.map((b) => ({
        ...b,
        items: allItems
          .filter((it) => it.batchId === b.id)
          .map((it) => ({
            ...it,
            recommendedAssigneeName: it.recommendedAssigneeId ? userMap.get(it.recommendedAssigneeId) || "Unknown" : "Unassigned",
            approvedAssigneeName: it.approvedAssigneeId ? userMap.get(it.approvedAssigneeId) || "Unknown" : null,
          })),
      }))
    );
  })
);

router.post(
  "/batches/:id/approve",
  asyncHandler(async (req: any, res) => {
    assertAiManager(req);
    try {
      const result = await approveAndExecuteBatch({
        batchId: String(req.params.id),
        approverUserId: req.userId,
        approverRole: req.userSystemRole || req.userRole || "MANAGER",
        itemOverrides: Array.isArray(req.body?.itemOverrides) ? req.body.itemOverrides : undefined,
      });
      res.json(result);
    } catch (err: any) {
      const msg = err?.message || "Failed to execute batch";
      const code = msg.includes("Kill Switch") ? 423 : msg.includes("Forbidden") ? 403 : 400;
      throw createError(msg, code);
    }
  })
);

router.post(
  "/batches/:id/reject",
  asyncHandler(async (req: any, res) => {
    assertAiManager(req);
    const reason = String(req.body?.reason || "Rejected by manager");
    const [updated] = await db
      .update(aiActionBatchesTable)
      .set({ status: "REJECTED", rejectedReason: reason, updatedAt: new Date() })
      .where(eq(aiActionBatchesTable.id, String(req.params.id)))
      .returning();
    if (!updated) throw createError("Batch not found", 404);
    res.json(updated);
  })
);

router.post(
  "/batches/:id/rollback",
  asyncHandler(async (req: any, res) => {
    assertAiManager(req);
    const reason = String(req.body?.reason || "Manager rollback");
    const result = await rollbackBatchExecution(String(req.params.id), req.userId, reason);
    res.json(result);
  })
);

router.get(
  "/employee-intelligence",
  asyncHandler(async (req: any, res) => {
    assertAiManager(req);
    const profiles = await db.select().from(aiEmployeeProfilesTable);
    const users = await db.select({ id: usersTable.id, name: usersTable.name, role: usersTable.role, department: usersTable.department }).from(usersTable);
    const userMap = new Map(users.map((u) => [u.id, u]));
    res.json(
      profiles.map((p) => ({
        ...p,
        userName: userMap.get(p.userId)?.name || "Unknown",
        userRole: userMap.get(p.userId)?.role || "Team",
        department: userMap.get(p.userId)?.department || "General",
      }))
    );
  })
);

router.post(
  "/employee-intelligence/recompute",
  asyncHandler(async (req: any, res) => {
    assertAiManager(req);
    const profiles = await recomputeEmployeeIntelligenceProfiles();
    res.json({ recomputed: profiles.length, profiles });
  })
);

router.get(
  "/memory",
  asyncHandler(async (req: any, res) => {
    assertAiManager(req);
    const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
    const rows = q
      ? await db
          .select()
          .from(aiMemoryTable)
          .where(or(ilike(aiMemoryTable.title, `%${q}%`), ilike(aiMemoryTable.content, `%${q}%`)))
          .orderBy(desc(aiMemoryTable.createdAt))
          .limit(30)
      : await db.select().from(aiMemoryTable).orderBy(desc(aiMemoryTable.createdAt)).limit(30);
    res.json(rows);
  })
);

export default router;
