import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { createPool, runMigrations } from "../src/index.js";

export const ADMIN_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://127.0.0.1:5432/postgres";

function withDatabase(baseUrl: string, databaseName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${databaseName}`;
  return url.toString();
}

export interface TestDatabase {
  name: string;
  url: string;
  pool: Pool;
  cleanup: () => Promise<void>;
}

export async function createTestDatabase(options: { migrate?: boolean } = {}): Promise<TestDatabase> {
  const admin = createPool({ connectionString: ADMIN_DATABASE_URL, ssl: false });
  const name = `aac_test_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
  } catch (error) {
    await admin.end().catch(() => undefined);
    throw error;
  }
  const url = withDatabase(ADMIN_DATABASE_URL, name);
  const pool = createPool({ connectionString: url, ssl: false });
  if (options.migrate !== false) {
    await runMigrations(pool);
  }
  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    await pool.end().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  };
  return { name, url, pool, cleanup };
}
