import { db } from "@workspace/db";
import {
  tasksTable,
  taskEventsTable,
  projectsTable,
  clientsTable,
  usersTable,
  contentPostsTable,
  dailyOpsReportsTable,
  dailyOpsSettingsTable,
} from "@workspace/db/schema";
import { and, desc, eq, gte, isNull, lte, sql } from "drizzle-orm";
import OpenAI from "openai";
import { logger } from "../lib/logger";

const DONE_STATUSES = new Set(["DONE", "COMPLETED"]);
const IN_PROGRESS_STATUSES = new Set(["IN_PROGRESS", "DOING", "ACTIVE"]);
const PENDING_STATUSES = new Set(["TODO", "PENDING", "BACKLOG", "OPEN"]);
const BLOCKED_STATUSES = new Set(["BLOCKED", "ON_HOLD"]);

/**
 * Compute UTC Date for a given YYYY-MM-DD and HH:mm in an IANA timezone.
 */
export function resolveZonedDateTime(dateStr: string, timeStr: string, timeZone: string): Date {
  const [y, m, d] = dateStr.split("-").map(Number);
  const [hh, mm] = timeStr.split(":").map(Number);
  // Start with UTC guess
  const utcGuess = new Date(Date.UTC(y, m - 1, d, hh, mm, 0, 0));
  // Format guess in target timezone to measure offset
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(utcGuess);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value || 0);
  const tzAsUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour") === 24 ? 0 : get("hour"),
    get("minute"),
    get("second")
  );
  const offsetMs = tzAsUtc - utcGuess.getTime();
  return new Date(utcGuess.getTime() - offsetMs);
}

export function getZonedDateString(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

export function getZonedTimeString(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const hh = parts.find((p) => p.type === "hour")?.value || "00";
  const mm = parts.find((p) => p.type === "minute")?.value || "00";
  return `${hh}:${mm}`;
}

export interface GenerateReportOptions {
  reportingDate?: string;
  cutoffTime?: string;
  timezone?: string;
  triggerType?: "SCHEDULED" | "MANUAL" | "CORRECTION";
  generatedBy?: string | null;
  correctionReason?: string | null;
  filters?: {
    employeeId?: string;
    department?: string;
    clientId?: string;
    projectId?: string;
  };
}

export async function calculateDailyOpsData(opts: GenerateReportOptions = {}) {
  const [settings] = await db
    .select()
    .from(dailyOpsSettingsTable)
    .where(eq(dailyOpsSettingsTable.id, "default"));

  const timezone = opts.timezone || settings?.timezone || "Asia/Kolkata";
  const cutoffTime = opts.cutoffTime || settings?.cutoffTime || "19:00";
  const reportingDate = opts.reportingDate || getZonedDateString(new Date(), timezone);

  const dayStartUtc = resolveZonedDateTime(reportingDate, "00:00", timezone);
  const cutoffUtc = resolveZonedDateTime(reportingDate, cutoffTime, timezone);
  const approachingLimitUtc = new Date(cutoffUtc.getTime() + 48 * 60 * 60 * 1000);

  // Load non-deleted tasks, active projects, clients, users, content posts, and events up to cutoff
  const [allTasks, allProjects, allClients, allUsers, allPosts, dayEvents, allTaskEventIds] =
    await Promise.all([
      db.select().from(tasksTable).where(isNull(tasksTable.deletedAt)),
      db.select().from(projectsTable).where(isNull(projectsTable.deletedAt)),
      db.select().from(clientsTable).where(isNull(clientsTable.deletedAt)),
      db.select({
        id: usersTable.id,
        name: usersTable.name,
        email: usersTable.email,
        role: usersTable.role,
        systemRole: usersTable.systemRole,
        department: usersTable.department,
        isActive: usersTable.isActive,
      }).from(usersTable),
      db.select().from(contentPostsTable),
      db
        .select()
        .from(taskEventsTable)
        .where(and(gte(taskEventsTable.occurredAt, dayStartUtc), lte(taskEventsTable.occurredAt, cutoffUtc))),
      db
        .selectDistinct({ taskId: taskEventsTable.taskId })
        .from(taskEventsTable)
        .where(lte(taskEventsTable.occurredAt, cutoffUtc)),
    ]);

  const projectMap = new Map(allProjects.map((p) => [p.id, p]));
  const clientMap = new Map(allClients.map((c) => [c.id, c]));
  const userMap = new Map(allUsers.map((u) => [u.id, u]));
  const tasksWithHistory = new Set(allTaskEventIds.map((r) => r.taskId));

  // Filter out archived/cancelled projects & inactive test records
  const archivedProjectIds = new Set(
    allProjects
      .filter((p) => ["ARCHIVED", "CANCELLED"].includes(String(p.status || "").toUpperCase()))
      .map((p) => p.id)
  );

  let excludedArchivedOrTest = 0;
  const activeTasks = allTasks.filter((t) => {
    if (t.projectId && archivedProjectIds.has(t.projectId)) {
      excludedArchivedOrTest++;
      return false;
    }
    if (String(t.status || "").toUpperCase() === "ARCHIVED") {
      excludedArchivedOrTest++;
      return false;
    }
    return true;
  });

  const taskMap = new Map(activeTasks.map((t) => [t.id, t]));

  // Group day events by taskId sorted chronologically, deduplicating identical events within 2s
  const eventsByTask = new Map<string, typeof dayEvents>();
  for (const ev of dayEvents.sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())) {
    if (!taskMap.has(ev.taskId)) continue;
    const list = eventsByTask.get(ev.taskId) || [];
    const prev = list[list.length - 1];
    if (
      prev &&
      prev.eventType === ev.eventType &&
      prev.toStatus === ev.toStatus &&
      prev.toAssigneeId === ev.toAssigneeId &&
      Math.abs(ev.occurredAt.getTime() - prev.occurredAt.getTime()) < 2000
    ) {
      continue; // Deduplicate duplicate status events
    }
    list.push(ev);
    eventsByTask.set(ev.taskId, list);
  }

  // Determine per-task daily state at cutoffUtc
  const completedTodayTasks: Array<{ task: typeof activeTasks[0]; completedBy: string | null }> = [];
  const reopenedTodayTasks: typeof activeTasks = [];
  const startedTodayTaskIds = new Set<string>();
  const assignedTodayByEmp = new Map<string, Set<string>>();
  let missingHistoryCount = 0;

  for (const t of activeTasks) {
    const hasHistory = tasksWithHistory.has(t.id);
    if (!hasHistory) missingHistoryCount++;

    const evs = eventsByTask.get(t.id) || [];
    let completedEvent: (typeof dayEvents)[0] | null = null;
    let wasReopenedAfterComplete = false;

    for (const ev of evs) {
      if (ev.eventType === "COMPLETED") {
        completedEvent = ev;
        wasReopenedAfterComplete = false;
      } else if (ev.eventType === "REOPENED") {
        if (completedEvent) {
          wasReopenedAfterComplete = true;
          completedEvent = null;
        }
      } else if (
        ev.eventType === "STATUS_CHANGED" &&
        IN_PROGRESS_STATUSES.has(String(ev.toStatus || "").toUpperCase())
      ) {
        startedTodayTaskIds.add(t.id);
      }

      if ((ev.eventType === "ASSIGNED" || ev.eventType === "REASSIGNED") && ev.toAssigneeId) {
        if (!assignedTodayByEmp.has(ev.toAssigneeId)) {
          assignedTodayByEmp.set(ev.toAssigneeId, new Set());
        }
        assignedTodayByEmp.get(ev.toAssigneeId)!.add(t.id);
      }
    }

    if (wasReopenedAfterComplete) {
      reopenedTodayTasks.push(t);
    }
    if (completedEvent && DONE_STATUSES.has(String(t.status || "").toUpperCase())) {
      completedTodayTasks.push({
        task: t,
        completedBy: completedEvent.completedBy || completedEvent.actorId || null,
      });
    }
  }

  const completedTodayIds = new Set(completedTodayTasks.map((x) => x.task.id));

  // Agency-wide counts
  const inProgressTasks = activeTasks.filter((t) =>
    IN_PROGRESS_STATUSES.has(String(t.status || "").toUpperCase())
  );
  const pendingTasks = activeTasks.filter((t) =>
    PENDING_STATUSES.has(String(t.status || "").toUpperCase())
  );
  const blockedTasks = activeTasks.filter((t) =>
    BLOCKED_STATUSES.has(String(t.status || "").toUpperCase())
  );
  const awaitingApprovalTasks = activeTasks.filter(
    (t) =>
      String(t.status || "").toUpperCase() === "IN_REVIEW" ||
      String(t.approvalStatus || "").toUpperCase() === "PENDING"
  );
  const overdueTasks = activeTasks.filter(
    (t) =>
      !DONE_STATUSES.has(String(t.status || "").toUpperCase()) &&
      t.dueDate &&
      new Date(t.dueDate).getTime() < cutoffUtc.getTime()
  );
  const approachingDeadlineTasks = activeTasks.filter(
    (t) =>
      !DONE_STATUSES.has(String(t.status || "").toUpperCase()) &&
      t.dueDate &&
      new Date(t.dueDate).getTime() >= cutoffUtc.getTime() &&
      new Date(t.dueDate).getTime() <= approachingLimitUtc.getTime()
  );
  const unassignedTasks = activeTasks.filter(
    (t) => !DONE_STATUSES.has(String(t.status || "").toUpperCase()) && !t.assigneeId
  );

  // Projects with significant delays (>=2 overdue tasks or overdue project deadline)
  const delayedProjects = allProjects
    .filter((p) => !archivedProjectIds.has(p.id) && String(p.status || "").toUpperCase() !== "COMPLETED")
    .map((p) => {
      const projOverdue = overdueTasks.filter((t) => t.projectId === p.id).length;
      const pastEnd = p.dueDate ? new Date(p.dueDate).getTime() < cutoffUtc.getTime() : false;
      return { projectId: p.id, projectName: p.name, overdueTasks: projOverdue, pastDeadline: pastEnd };
    })
    .filter((p) => p.overdueTasks >= 2 || p.pastDeadline);

  const agencyMetrics = {
    reportingDate,
    timezone,
    cutoffTimestamp: cutoffUtc.toISOString(),
    totalActiveTasks: activeTasks.length,
    completedToday: completedTodayTasks.length,
    startedToday: startedTodayTaskIds.size,
    reopenedToday: reopenedTodayTasks.length,
    inProgress: inProgressTasks.length,
    pending: pendingTasks.length,
    overdueAtCutoff: overdueTasks.length,
    blocked: blockedTasks.length,
    awaitingApproval: awaitingApprovalTasks.length,
    missingOwner: unassignedTasks.length,
    approachingDeadlines: approachingDeadlineTasks.length,
    delayedProjectsCount: delayedProjects.length,
    delayedProjects,
    unassignedTaskItems: unassignedTasks.slice(0, 15).map((t) => ({ id: t.id, title: t.title, status: t.status })),
    overdueTaskItems: overdueTasks.slice(0, 20).map((t) => ({
      id: t.id,
      title: t.title,
      assigneeName: t.assigneeId ? userMap.get(t.assigneeId)?.name || "Unknown" : "Unassigned",
      dueDate: t.dueDate,
    })),
    blockedTaskItems: blockedTasks.slice(0, 15).map((t) => ({
      id: t.id,
      title: t.title,
      assigneeName: t.assigneeId ? userMap.get(t.assigneeId)?.name || "Unknown" : "Unassigned",
    })),
  };

  // Employee-wise metrics (active employees/users, excluding CLIENT role)
  const activeEmployees = allUsers.filter(
    (u) => u.isActive !== false && String(u.systemRole || "").toUpperCase() !== "CLIENT"
  );

  const employeeMetrics = activeEmployees.map((emp) => {
    const ownedTasks = activeTasks.filter((t) => t.assigneeId === emp.id);
    const completedByMeToday = completedTodayTasks.filter((x) => x.completedBy === emp.id);
    const assignedCompletedToday = completedTodayTasks.filter((x) => x.task.assigneeId === emp.id);
    const empInProgress = ownedTasks.filter((t) => IN_PROGRESS_STATUSES.has(String(t.status || "").toUpperCase()));
    const empPending = ownedTasks.filter((t) => PENDING_STATUSES.has(String(t.status || "").toUpperCase()));
    const empOverdue = ownedTasks.filter(
      (t) => !DONE_STATUSES.has(String(t.status || "").toUpperCase()) && t.dueDate && new Date(t.dueDate).getTime() < cutoffUtc.getTime()
    );
    const empBlocked = ownedTasks.filter((t) => BLOCKED_STATUSES.has(String(t.status || "").toUpperCase()));
    const empAwaitingApproval = ownedTasks.filter(
      (t) => String(t.status || "").toUpperCase() === "IN_REVIEW" || String(t.approvalStatus || "").toUpperCase() === "PENDING"
    );
    const assignedTodayCount = assignedTodayByEmp.get(emp.id)?.size || 0;

    // Significant activity performed by this employee today (actorId === emp.id)
    const actorEvents = dayEvents.filter((ev) => ev.actorId === emp.id && taskMap.has(ev.taskId));
    const activityLines = Array.from(
      new Set(
        actorEvents.map((ev) => {
          const tTitle = taskMap.get(ev.taskId)?.title || ev.taskId;
          return `${ev.eventType}: ${tTitle}${ev.toStatus ? ` (${ev.toStatus})` : ""}`;
        })
      )
    ).slice(0, 10);

    return {
      employeeId: emp.id,
      employeeName: emp.name,
      department: emp.department || "General",
      role: emp.systemRole || emp.role,
      completedByEmployeeToday: completedByMeToday.length,
      assignedTasksCompletedToday: assignedCompletedToday.length,
      inProgress: empInProgress.length,
      pending: empPending.length,
      overdue: empOverdue.length,
      blocked: empBlocked.length,
      awaitingApproval: empAwaitingApproval.length,
      assignedToday: assignedTodayCount,
      totalAssigned: ownedTasks.length,
      activityLines,
      completedTasks: completedByMeToday.map((x) => ({ id: x.task.id, title: x.task.title })),
      overdueTasks: empOverdue.map((t) => ({ id: t.id, title: t.title, dueDate: t.dueDate })),
      blockedTasks: empBlocked.map((t) => ({ id: t.id, title: t.title })),
    };
  }).sort((a, b) => {
    const aActiveScore = a.completedByEmployeeToday * 3 + a.inProgress * 2 + a.pending + a.overdue + a.blocked + a.totalAssigned;
    const bActiveScore = b.completedByEmployeeToday * 3 + b.inProgress * 2 + b.pending + b.overdue + b.blocked + b.totalAssigned;
    const aHasWork = aActiveScore > 0 ? 1 : 0;
    const bHasWork = bActiveScore > 0 ? 1 : 0;
    if (bHasWork !== aHasWork) return bHasWork - aHasWork;
    if (b.completedByEmployeeToday !== a.completedByEmployeeToday) {
      return b.completedByEmployeeToday - a.completedByEmployeeToday;
    }
    if (bActiveScore !== aActiveScore) return bActiveScore - aActiveScore;
    const aIsFounder = String(a.role || "").toUpperCase() === "SUPER_ADMIN" ? 1 : 0;
    const bIsFounder = String(b.role || "").toUpperCase() === "SUPER_ADMIN" ? 1 : 0;
    if (aIsFounder !== bIsFounder) return aIsFounder - bIsFounder;
    return String(a.employeeName || "").localeCompare(String(b.employeeName || ""));
  });

  // Client-wise metrics
  const clientMetrics = allClients.map((client) => {
    const clientProjects = allProjects.filter(
      (p) => p.clientId === client.id && !archivedProjectIds.has(p.id)
    );
    const clientProjIds = new Set(clientProjects.map((p) => p.id));
    const clientTasks = activeTasks.filter((t) => t.projectId && clientProjIds.has(t.projectId));
    const clientCompletedToday = clientTasks.filter((t) => completedTodayIds.has(t.id)).length;
    const clientRemaining = clientTasks.filter((t) => !DONE_STATUSES.has(String(t.status || "").toUpperCase())).length;
    const clientOverdue = clientTasks.filter(
      (t) => !DONE_STATUSES.has(String(t.status || "").toUpperCase()) && t.dueDate && new Date(t.dueDate).getTime() < cutoffUtc.getTime()
    ).length;
    const clientPendingApprovals = clientTasks.filter(
      (t) => String(t.status || "").toUpperCase() === "IN_REVIEW" || String(t.approvalStatus || "").toUpperCase() === "PENDING"
    ).length;
    const clientUpcoming = clientTasks.filter(
      (t) =>
        !DONE_STATUSES.has(String(t.status || "").toUpperCase()) &&
        t.dueDate &&
        new Date(t.dueDate).getTime() >= cutoffUtc.getTime() &&
        new Date(t.dueDate).getTime() <= approachingLimitUtc.getTime()
    ).length;
    const clientPosts = allPosts.filter((cp) => cp.clientId === client.id);
    const publishedPosts = clientPosts.filter((cp) => cp.status === "PUBLISHED").length;

    return {
      clientId: client.id,
      clientName: client.companyName,
      activeProjects: clientProjects.filter((p) => String(p.status || "").toUpperCase() !== "COMPLETED").length,
      completedToday: clientCompletedToday,
      remainingTasks: clientRemaining,
      overdueDeliverables: clientOverdue,
      pendingApprovals: clientPendingApprovals,
      upcomingDeadlines: clientUpcoming,
      contentTotal: clientPosts.length,
      contentPublished: publishedPosts,
    };
  });

  // Format consolidated management report
  const consolidatedLines = [
    `📊 BLINKBEYOND DAILY OPERATIONS REPORT`,
    `📅 Date: ${reportingDate} (Cutoff: ${cutoffTime} ${timezone})`,
    ``,
    `🏢 AGENCY SUMMARY`,
    `• Completed Today: ${agencyMetrics.completedToday}`,
    `• Started Today: ${agencyMetrics.startedToday}`,
    `• Reopened Today: ${agencyMetrics.reopenedToday}`,
    `• In Progress: ${agencyMetrics.inProgress}`,
    `• Pending / To-Do: ${agencyMetrics.pending}`,
    `• Overdue at Cutoff: ${agencyMetrics.overdueAtCutoff}`,
    `• Blocked: ${agencyMetrics.blocked}`,
    `• Awaiting Approval: ${agencyMetrics.awaitingApproval}`,
    `• Missing Task Owner: ${agencyMetrics.missingOwner}`,
    `• Approaching Deadlines (48h): ${agencyMetrics.approachingDeadlines}`,
    ``,
    `👥 EMPLOYEE SUMMARY`,
    ...employeeMetrics.map(
      (e) =>
        `• ${e.employeeName}: Done=${e.completedByEmployeeToday} | InProg=${e.inProgress} | Pending=${e.pending} | Overdue=${e.overdue} | Blocked=${e.blocked}`
    ),
    ``,
    `🤝 CLIENT SUMMARY`,
    ...clientMetrics
      .filter((c) => c.activeProjects > 0 || c.remainingTasks > 0 || c.completedToday > 0)
      .slice(0, 15)
      .map(
        (c) =>
          `• ${c.clientName}: Projects=${c.activeProjects} | Done=${c.completedToday} | Remaining=${c.remainingTasks} | Overdue=${c.overdueDeliverables} | Approvals=${c.pendingApprovals}`
      ),
  ];

  if (agencyMetrics.overdueAtCutoff > 0 || agencyMetrics.blocked > 0 || agencyMetrics.missingOwner > 0) {
    consolidatedLines.push(``, `⚠️ MANAGEMENT ATTENTION REQUIRED`);
    if (agencyMetrics.overdueAtCutoff > 0) consolidatedLines.push(`• ${agencyMetrics.overdueAtCutoff} task(s) overdue at cutoff`);
    if (agencyMetrics.blocked > 0) consolidatedLines.push(`• ${agencyMetrics.blocked} task(s) currently blocked`);
    if (agencyMetrics.missingOwner > 0) consolidatedLines.push(`• ${agencyMetrics.missingOwner} active task(s) without an assigned owner`);
    if (delayedProjects.length > 0) consolidatedLines.push(`• ${delayedProjects.length} project(s) with significant delays`);
  }

  const employeeReports = employeeMetrics.map((e) => ({
    employeeId: e.employeeId,
    employeeName: e.employeeName,
    metrics: e,
    reportText: [
      `👤 ${e.employeeName} (${e.department}) — ${reportingDate}`,
      `• Completed by Employee Today: ${e.completedByEmployeeToday} (Assigned Completed: ${e.assignedTasksCompletedToday})`,
      `• In Progress: ${e.inProgress} | Pending: ${e.pending} | Overdue: ${e.overdue} | Blocked: ${e.blocked} | Awaiting Approval: ${e.awaitingApproval}`,
      e.completedTasks.length > 0 ? `✅ Completed: ${e.completedTasks.map((t) => t.title).join(", ")}` : `✅ Completed: None`,
      e.overdueTasks.length > 0 ? `⏰ Overdue: ${e.overdueTasks.map((t) => t.title).join(", ")}` : ``,
      e.blockedTasks.length > 0 ? `⛔ Blocked: ${e.blockedTasks.map((t) => t.title).join(", ")}` : ``,
      e.activityLines.length > 0 ? `📝 Activity: ${e.activityLines.slice(0, 4).join("; ")}` : ``,
    ]
      .filter(Boolean)
      .join("\n"),
  }));

  let aiSummary: string | null = null;
  if (settings?.aiSummaryEnabled) {
    aiSummary = await tryGenerateOptionalAISummary(agencyMetrics, employeeMetrics);
  }

  return {
    reportingDate,
    timezone,
    cutoffTimestamp: cutoffUtc,
    agencyMetrics,
    employeeMetrics,
    clientMetrics,
    consolidatedText: consolidatedLines.join("\n"),
    employeeReports,
    aiSummary,
    sourceMetadata: {
      sourceVersion: "1.0",
      totalActiveTasksEvaluated: activeTasks.length,
      excludedArchivedOrTest,
      tasksWithoutEventHistory: missingHistoryCount,
      historyCoverageNote:
        missingHistoryCount > 0
          ? `${missingHistoryCount} active task(s) have no historical task_events; historical transitions are not fabricated.`
          : "Full event history available",
      dayStartUtc: dayStartUtc.toISOString(),
      cutoffUtc: cutoffUtc.toISOString(),
    },
  };
}

async function tryGenerateOptionalAISummary(agencyMetrics: any, employeeMetrics: any[]): Promise<string | null> {
  const openRouterKey = process.env.OPENROUTER_API_KEY;
  const openAiKey = process.env.OPENAI_API_KEY;
  if (!openRouterKey && !openAiKey) return null;

  try {
    const client = openRouterKey
      ? new OpenAI({ apiKey: openRouterKey, baseURL: "https://openrouter.ai/api/v1" })
      : new OpenAI({ apiKey: openAiKey, baseURL: "https://api.openai.com/v1" });
    const model = openRouterKey ? "google/gemini-2.0-flash-001" : "gpt-4o-mini";

    const completion = await client.chat.completions.create({
      model,
      temperature: 0.2,
      max_tokens: 300,
      messages: [
        {
          role: "system",
          content:
            "Summarize these deterministic daily agency metrics for management in 3-4 concise bullet points. NEVER invent numbers, tasks, or productivity scores.",
        },
        {
          role: "user",
          content: JSON.stringify({
            agency: {
              completedToday: agencyMetrics.completedToday,
              inProgress: agencyMetrics.inProgress,
              overdue: agencyMetrics.overdueAtCutoff,
              blocked: agencyMetrics.blocked,
              awaitingApproval: agencyMetrics.awaitingApproval,
              missingOwner: agencyMetrics.missingOwner,
            },
            employeesWithBlockersOrOverdue: employeeMetrics
              .filter((e) => e.overdue > 0 || e.blocked > 0)
              .map((e) => ({ name: e.employeeName, overdue: e.overdue, blocked: e.blocked })),
          }),
        },
      ],
    });
    return completion.choices[0]?.message?.content?.trim() || null;
  } catch (err) {
    logger.warn({ err }, "[DailyOps] Optional AI summary skipped");
    return null;
  }
}

export async function generateAndSaveDailySnapshot(opts: GenerateReportOptions = {}) {
  const calculated = await calculateDailyOpsData(opts);

  return await db.transaction(async (tx) => {
    const existing = await tx
      .select()
      .from(dailyOpsReportsTable)
      .where(
        and(
          eq(dailyOpsReportsTable.reportingDate, calculated.reportingDate),
          eq(dailyOpsReportsTable.isLatest, true)
        )
      )
      .orderBy(desc(dailyOpsReportsTable.version))
      .limit(1);

    // If not an explicit correction and a snapshot already exists for this date during scheduled run, return existing
    if (existing.length > 0 && opts.triggerType === "SCHEDULED") {
      return { report: existing[0], created: false };
    }

    let nextVersion = 1;
    let supersedesReportId: string | null = null;
    if (existing.length > 0) {
      nextVersion = existing[0].version + 1;
      supersedesReportId = existing[0].id;
      await tx
        .update(dailyOpsReportsTable)
        .set({ isLatest: false })
        .where(eq(dailyOpsReportsTable.id, existing[0].id));
    }

    const [created] = await tx
      .insert(dailyOpsReportsTable)
      .values({
        id: crypto.randomUUID(),
        reportingDate: calculated.reportingDate,
        version: nextVersion,
        isLatest: true,
        supersedesReportId,
        correctionReason: opts.correctionReason || null,
        timezone: calculated.timezone,
        cutoffTimestamp: calculated.cutoffTimestamp,
        triggerType: opts.triggerType || (supersedesReportId ? "CORRECTION" : "MANUAL"),
        agencyMetrics: calculated.agencyMetrics,
        employeeMetrics: calculated.employeeMetrics,
        clientMetrics: calculated.clientMetrics,
        consolidatedText: calculated.consolidatedText,
        employeeReports: calculated.employeeReports,
        aiSummary: calculated.aiSummary,
        sourceMetadata: calculated.sourceMetadata,
        deliveryStatus: "PENDING",
        generatedBy: opts.generatedBy || "SYSTEM_SCHEDULER",
        generatedAt: new Date(),
      })
      .returning();

    return { report: created, created: true };
  });
}
