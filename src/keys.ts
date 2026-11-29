import pg from "pg";
import { loadConfig } from "./config.js";
import { PgRepository } from "./db/repository.js";

const name = process.argv[2];
if (!name) {
  console.error("usage: keys:create <name>");
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: loadConfig().DATABASE_URL });
try {
  const key = await new PgRepository(pool).createKey(name);
  // Printed once; only the SHA-256 hash is stored.
  console.log(key);
} finally {
  await pool.end();
}
