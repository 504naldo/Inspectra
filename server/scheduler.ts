/**
 * scheduler.ts
 *
 * Server-side background jobs. Called once on startup and then on a 24-hour interval.
 * Each inspection is committed atomically, once per scheduled month.
 */

import * as db from "./db.js";
import { runWithDb } from "./db/client";

const LEAD_DAYS = 14; // Create pending jobs this many days before nextDueAt
const AUTO_NOTES = "Auto-created by scheduler — assign a technician to confirm.";

function toYYYYMM(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function jobTypeFor(frequency: string): "annual" | "semi_annual" | "quarterly" | "monthly" {
  const map: Record<string, "annual" | "semi_annual" | "quarterly" | "monthly"> = {
    annual: "annual",
    semi_annual: "semi_annual",
    quarterly: "quarterly",
    monthly: "monthly",
  };
  return map[frequency] ?? "annual";
}

/**
 * Auto-schedule recurring inspections.
 * For each active service schedule whose nextDueAt falls within the next LEAD_DAYS,
 * create a pending job (unassigned) if none already exists for that period.
 * Also creates an in-app notification targeted at office/admin users.
 */
export async function runAutoScheduler(options: { shouldContinue?: () => boolean } = {}): Promise<void> {
  const shouldContinue = options.shouldContinue ?? (() => true);
  try {
    if (!shouldContinue()) return;
    const allCompanies = await db.getAllCompanies();
    for (const company of allCompanies) {
      if (!shouldContinue()) return;
      await processCompany(company.id, shouldContinue);
    }
  } catch (err) {
    console.error("[scheduler] Auto-scheduler error:", err);
  }
}

async function processCompany(companyId: number, shouldContinue: () => boolean): Promise<void> {
  const dueSoon = await db.getServiceSchedulesDueSoon(companyId, LEAD_DAYS);

  for (const candidate of dueSoon) {
    // Finish an admitted transaction, but do not start another during drain.
    if (!shouldContinue()) return;
    try {
      const database = await db.getDb();
      if (!database) throw new Error("Database not available");
      const result = await database.transaction(tx => runWithDb(tx, async () => {
        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() + LEAD_DAYS);
        // Serialize concurrent scheduler passes on this schedule and recheck due status
        // after locking; the initial scan is only a hint.
        const sched = await db.lockDueServiceScheduleForScheduler(tx, companyId, candidate.id, cutoff);
        if (!sched) return;

        const targetDate = sched.nextDueAt ? new Date(sched.nextDueAt) : new Date();
        const trackingMonth = toYYYYMM(targetDate);
        const existing = await db.getMonthlyTrackingByScheduleAndMonth(sched.id, trackingMonth);
        if (existing) {
          // A legacy interruption might also have written an unlinked job.
          // Flag these for reconciliation rather than guessing or duplicating work.
          if (existing.notes === AUTO_NOTES && existing.linkedJobId == null) {
            return { kind: "legacy-unlinked", trackingId: existing.id } as const;
          }
          return;
        }

        const site = await db.getSiteById(sched.siteId);
        if (!site || site.companyId !== companyId || site.customerOrgId !== sched.customerOrgId) {
          return { kind: "site-mismatch" } as const;
        }

        const jobNumber = `JOB-${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
        const job = await db.createJob({
          companyId,
          siteId: sched.siteId,
          customerOrgId: sched.customerOrgId,
          jobNumber,
          title: `${sched.serviceType} — ${site.name}`,
          jobType: jobTypeFor(sched.frequency),
          status: "pending",
          priority: "medium",
          scheduledDate: targetDate,
        });

        await db.createMonthlyTracking({
          serviceScheduleId: sched.id,
          siteId: sched.siteId,
          buildingId: sched.buildingId ?? site.buildingId ?? undefined,
          customerOrgId: sched.customerOrgId,
          companyId,
          trackingMonth,
          serviceType: sched.serviceType,
          status: "scheduled",
          scheduledDate: targetDate,
          linkedJobId: job.id,
          reportStatus: "none",
          notes: AUTO_NOTES,
        });

        const dedupeKey = `auto-schedule-${sched.id}-${trackingMonth}`;
        if (!(await db.hasUndismissedNotification(companyId, dedupeKey))) {
          await db.createNotification({
            companyId,
            roleTarget: "office",
            type: "auto_scheduled_job",
            severity: "info",
            title: `Inspection auto-scheduled: ${site.name}`,
            message: `${sched.serviceType} is due ${targetDate.toLocaleDateString("en-CA")}. Job ${jobNumber} created — assign a technician.`,
            href: "/admin/dispatch",
            dedupeKey,
          });
        }
        return { kind: "created", jobNumber } as const;
      }), { isolationLevel: "read committed" });

      if (result?.kind === "created") {
        console.log(`[scheduler] Auto-created job ${result.jobNumber} for schedule ${candidate.id}`);
      } else if (result?.kind === "legacy-unlinked") {
        console.warn(`[scheduler] Tracking ${result.trackingId} for schedule ${candidate.id} has no linked job; review before retrying`);
      } else if (result?.kind === "site-mismatch") {
        console.warn(`[scheduler] No matching site for schedule ${candidate.id}; review schedule ownership`);
      }
    } catch (err) {
      console.warn(`[scheduler] Failed to process schedule ${candidate.id}:`, err);
    }
  }
}
