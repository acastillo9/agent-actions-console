import { Pool, type PoolConfig } from "pg";

export interface DatabaseOptions {
  connectionString: string;
  ssl: boolean;
}

export function createPool(options: DatabaseOptions): Pool {
  const config: PoolConfig = {
    connectionString: options.connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    ...(options.ssl ? { ssl: { rejectUnauthorized: true } } : {}),
  };
  const pool = new Pool(config);
  // Avoid crashing the process on an idle-client error; callers get errors on queries.
  pool.on("error", () => undefined);
  return pool;
}
