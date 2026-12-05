// Shared Drizzle client (lazy singleton).
//
// Extracted from server/db.ts so that domain data-access modules (e.g.
// server/db/jobs.ts) and server/db.ts itself can share one connection without
// importing each other. server/db.ts re-exports getDb, so existing
// `import { getDb } from "../db"` call sites are unchanged.

import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import * as schema from "../../drizzle/schema";
import { AsyncLocalStorage } from "node:async_hooks";
import { ownMysqlClient, ownTransactions } from "./runtimeOwnership";

/** Query interface shared by the pooled client and an in-flight transaction. */
export type Db = Omit<ReturnType<typeof drizzle>, "$client">;

let _db: Db | null = null;
let client: { end: () => Promise<void> } | null = null;
let closing = false;
const transactionContext = new AsyncLocalStorage<Db>();
export function runWithDb<T>(db: Db, fn: () => Promise<T>): Promise<T> {
  return transactionContext.run(db, fn);
}

export async function getDb() {
  const transaction = transactionContext.getStore();
  if (transaction) return transaction;
  if (closing) throw new Error("Database is closing");
  if (!_db && process.env.DATABASE_URL) {
    try {
      // Same URI options as Drizzle's string constructor, with the promise client
      // supplied explicitly so ownership wraps the promises used by its session.
      const pool = ownMysqlClient(mysql.createPool({ uri: process.env.DATABASE_URL }));
      client = pool;
      const database = drizzle(pool, { schema, mode: "default" });
      _db = ownTransactions(database);
    } catch (error) {
      console.warn("[Database] Failed to connect:", error);
      _db = null;
    }
  }
  return _db;
}

/** Called only after admitted requests and their owned tasks have settled. */
export async function closeDatabase(): Promise<void> {
  closing = true;
  if (client) await client.end();
  client = null;
  _db = null;
}
