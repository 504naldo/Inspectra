import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/mysql2";
import { migrate } from "drizzle-orm/mysql2/migrator";
import mysql, { type RowDataPacket } from "mysql2/promise";
import { expect, it } from "vitest";
import { runWithDb } from "./db/client";
import { runAutoScheduler } from "./scheduler";

it.skipIf(!process.env.DATABASE_URL)(
  "atomically retries an interrupted inspection and serializes concurrent scheduler runs in MySQL",
  async () => {
    const url = new URL(process.env.DATABASE_URL!);
    if (url.protocol !== "mysql:" ||
        !["127.0.0.1", "localhost"].includes(url.hostname) ||
        !/^\/inspectra_[a-zA-Z0-9_]+$/.test(url.pathname)) {
      throw new Error("Scheduler integration test requires an isolated loopback Inspectra database");
    }
    // Do not use the named database. This suite owns only its new random schema.
    url.search = "";
    url.pathname = "/";
    const name = "inspectra_scheduler_" + randomUUID().replaceAll("-", "");
    const admin = await mysql.createConnection(url.toString());
    let pool: mysql.Pool | undefined;
    let created = false;
    try {
      await admin.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
      created = true;
      url.pathname = "/" + name;
      const fixture = mysql.createPool(url.toString());
      pool = fixture;
      const db = drizzle(fixture);
      await migrate(db, { migrationsFolder: "drizzle" });
      await fixture.query("INSERT INTO companies(id,name) VALUES(1,'Scheduler fixture')");
      await fixture.query("INSERT INTO customer_orgs(id,companyId,name) VALUES(1,1,'Fictional customer')");
      await fixture.query("INSERT INTO sites(id,companyId,customerOrgId,name) VALUES(1,1,1,'Fictional site')");
      await fixture.query(`INSERT INTO service_schedules
        (id,siteId,customerOrgId,companyId,serviceType,frequency,nextDueAt)
        VALUES (1,1,1,1,'Fictional annual test','annual',DATE_ADD(NOW(),INTERVAL 3 DAY))`);
      const tick = () => runWithDb(db, runAutoScheduler);
      const counts = async () => {
        const [rows] = await fixture.query<RowDataPacket[]>(`SELECT
          (SELECT COUNT(*) FROM jobs) AS jobs,
          (SELECT COUNT(*) FROM monthly_service_tracking) AS tracking,
          (SELECT COUNT(*) FROM monthly_service_tracking tr JOIN jobs j ON j.id=tr.linkedJobId
            WHERE tr.serviceScheduleId=1 AND tr.status='scheduled' AND j.status='pending') AS linked,
          (SELECT COUNT(*) FROM notifications WHERE roleTarget='office' AND type='auto_scheduled_job') AS notices`);
        return Object.values(rows[0]).map(Number);
      };

      // Fail the last write so successful rollback has to undo both earlier writes.
      await fixture.query(`CREATE TRIGGER fixture_stop_notification BEFORE INSERT ON notifications
        FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Fictional write failure'`);
      await tick();
      expect(await counts()).toEqual([0, 0, 0, 0]);
      await fixture.query("DROP TRIGGER fixture_stop_notification");

      await Promise.all([tick(), tick(), tick()]);
      expect(await counts()).toEqual([1, 1, 1, 1]);
      await tick();
      expect(await counts()).toEqual([1, 1, 1, 1]);
    } finally {
      try {
        await pool?.end();
        if (created) await admin.query(`DROP DATABASE \`${name}\``);
      } finally {
        await admin.end();
      }
    }
  },
  60_000,
);
