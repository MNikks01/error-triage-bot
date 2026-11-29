import pino from "pino";
import { loadConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { PgRepository } from "./db/repository.js";

const name = process.argv[2];
if (!name) {
  console.error("usage: keys:create <name>");
  process.exit(1);
}
const config = loadConfig();
const pool = createPool(config, pino({ level: config.LOG_LEVEL }), "error-triage-keys");
try {
  const key = await new PgRepository(pool).createKey(name);
  // Printed once; only the SHA-256 hash is stored.
  console.log(key);
} finally {
  await pool.end();
}
