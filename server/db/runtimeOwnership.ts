import { trackRuntimeWork } from "../_core/runtimeLifecycle";

const instrumented = new WeakSet<object>();

/**
 * Own the driver's actual promises, not just Promise.all's fail-fast parent.
 * Keep the same client, arguments, results and errors; never inspect SQL/values.
 */
export function ownMysqlClient<T extends object>(client: T): T {
  if (instrumented.has(client)) return client;
  instrumented.add(client);
  const methods = client as Record<string, unknown>;
  for (const name of ["query", "execute", "beginTransaction", "commit", "rollback"]) {
    const original = methods[name];
    if (typeof original !== "function") continue;
    methods[name] = function (this: object, ...args: unknown[]) {
      return trackRuntimeWork(() => Reflect.apply(original, this, args));
    };
  }
  const getConnection = methods.getConnection;
  if (typeof getConnection === "function") {
    methods.getConnection = function (this: object, ...args: unknown[]) {
      return trackRuntimeWork(async () => {
        const connection = await Reflect.apply(getConnection, this, args);
        return ownMysqlClient(connection);
      });
    };
  }
  return client;
}

export function ownTransactions<T extends object>(database: T): T {
  const methods = database as Record<string, unknown>;
  const original = methods.transaction;
  if (typeof original === "function") {
    methods.transaction = function (this: object, ...args: unknown[]) {
      return trackRuntimeWork(() => Reflect.apply(original, this, args));
    };
  }
  return database;
}
