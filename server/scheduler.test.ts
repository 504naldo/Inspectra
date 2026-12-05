import { beforeEach, describe, expect, it, vi } from "vitest";
import * as db from "./db";
import { runAutoScheduler } from "./scheduler";

vi.mock("./db", () => ({
  getDb: vi.fn(),
  getAllCompanies: vi.fn(),
  getServiceSchedulesDueSoon: vi.fn(),
  lockDueServiceScheduleForScheduler: vi.fn(),
  getMonthlyTrackingByScheduleAndMonth: vi.fn(),
  getSiteById: vi.fn(),
  createJob: vi.fn(),
  createMonthlyTracking: vi.fn(),
  hasUndismissedNotification: vi.fn(),
  createNotification: vi.fn(),
}));

const due = { id: 8, companyId: 2, customerOrgId: 3, siteId: 4,
  serviceType: "Fictional backflow", frequency: "annual", nextDueAt: new Date("2030-05-03T12:00:00Z") };
const site = { id: 4, companyId: 2, customerOrgId: 3, name: "Fictional site" };
type Job = Parameters<typeof db.createJob>[0] & { id: number };
type Tracking = Parameters<typeof db.createMonthlyTracking>[0] & { id: number };
type Notice = Parameters<typeof db.createNotification>[0];
type State = { jobs: Job[]; tracking: Tracking[]; notices: Notice[] };
let saved: State, pending: State | undefined, previous: Promise<void>;
const conn = {
  async transaction<T>(fn: (connection: unknown) => Promise<T>) {
    const prior = previous;
    let release!: () => void;
    previous = new Promise(resolve => { release = resolve; });
    await prior;
    pending = structuredClone(saved);
    try {
      const result = await fn(conn);
      saved = pending;
      return result;
    } finally {
      pending = undefined;
      release();
    }
  },
};
function transactionState() {
  if (!pending) throw new Error("Expected scheduler transaction");
  return pending;
}

beforeEach(() => {
  vi.resetAllMocks();
  saved = { jobs: [], tracking: [], notices: [] };
  pending = undefined;
  previous = Promise.resolve();
  vi.mocked(db.getDb).mockResolvedValue(conn as never);
  vi.mocked(db.getAllCompanies).mockResolvedValue([{ id: 2 } as never]);
  vi.mocked(db.getServiceSchedulesDueSoon).mockResolvedValue([due as never]);
  vi.mocked(db.lockDueServiceScheduleForScheduler).mockResolvedValue(due as never);
  vi.mocked(db.getSiteById).mockResolvedValue(site as never);
  vi.mocked(db.getMonthlyTrackingByScheduleAndMonth)
    .mockImplementation(async () => transactionState().tracking[0] as never);
  vi.mocked(db.createJob).mockImplementation(async data => {
    const row = { ...data, id: 89 };
    transactionState().jobs.push(row);
    return row;
  });
  vi.mocked(db.createMonthlyTracking).mockImplementation(async data => {
    const row = { ...data, id: 92 };
    transactionState().tracking.push(row);
    return row;
  });
  vi.mocked(db.hasUndismissedNotification).mockImplementation(async () => transactionState().notices.length > 0);
  vi.mocked(db.createNotification).mockImplementation(async data => { transactionState().notices.push(data); });
});

describe("recurring inspection scheduler", () => {
  it.each(["createJob", "createMonthlyTracking", "createNotification"] as const)(
    "rolls back %s failure, then creates one linked inspection on retry",
    async (step) => {
      vi.mocked(db[step]).mockRejectedValueOnce(new Error("Fictional transient write failure"));
      await runAutoScheduler();
      expect(saved).toEqual({ jobs: [], tracking: [], notices: [] });
      await runAutoScheduler();
      await runAutoScheduler();
      expect(saved.jobs).toHaveLength(1);
      expect(saved.jobs[0]).toMatchObject({ status: "pending", companyId: 2 });
      expect(saved.tracking).toHaveLength(1);
      expect(saved.tracking[0]).toMatchObject({ linkedJobId: 89, status: "scheduled" });
      expect(saved.notices).toHaveLength(1);
      expect(saved.notices[0]).toMatchObject({ roleTarget: "office", type: "auto_scheduled_job" });
    },
  );

  it("takes the row lock before the duplicate check and honors a due status change", async () => {
    vi.mocked(db.lockDueServiceScheduleForScheduler).mockResolvedValueOnce(undefined);
    await runAutoScheduler();
    expect(db.lockDueServiceScheduleForScheduler).toHaveBeenCalledWith(conn, 2, 8, expect.any(Date));
    expect(db.getMonthlyTrackingByScheduleAndMonth).not.toHaveBeenCalled();
    expect(saved.jobs).toHaveLength(0);
  });

  it("flags a legacy unlinked automatic tracking record without guessing at a repair", async () => {
    vi.mocked(db.getMonthlyTrackingByScheduleAndMonth).mockResolvedValueOnce({
      id: 75, linkedJobId: null, notes: "Auto-created by scheduler — assign a technician to confirm.",
    } as never);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await runAutoScheduler();
      expect(warning).toHaveBeenCalledWith(expect.stringContaining("Tracking 75"));
      expect(saved.jobs).toHaveLength(0);
      expect(saved.notices).toHaveLength(0);
    } finally {
      warning.mockRestore();
    }
  });

  it("does not create work for a site outside the schedule's company or customer", async () => {
    vi.mocked(db.getSiteById).mockResolvedValueOnce({ ...site, customerOrgId: 99 } as never);
    await runAutoScheduler();
    expect(saved).toEqual({ jobs: [], tracking: [], notices: [] });
  });

  it("leaves existing manually maintained tracking alone", async () => {
    vi.mocked(db.getMonthlyTrackingByScheduleAndMonth).mockResolvedValueOnce({
      id: 76, linkedJobId: null, notes: "Office will schedule",
    } as never);
    await runAutoScheduler();
    expect(saved.jobs).toHaveLength(0);
    expect(saved.notices).toHaveLength(0);
  });

  it("finishes the admitted schedule but starts no next transaction after drain", async () => {
    let allowed = true;
    vi.mocked(db.getServiceSchedulesDueSoon).mockResolvedValue([due, { ...due, id: 9 }] as never);
    vi.mocked(db.createNotification).mockImplementation(async data => {
      transactionState().notices.push(data);
      allowed = false;
    });
    await runAutoScheduler({ shouldContinue: () => allowed });
    expect(saved.jobs).toHaveLength(1);
    expect(saved.tracking).toHaveLength(1);
    expect(saved.notices).toHaveLength(1);
    expect(db.lockDueServiceScheduleForScheduler).toHaveBeenCalledTimes(1);
  });
});
