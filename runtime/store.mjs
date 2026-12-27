import pg from "pg";
import fs from "node:fs/promises";
import path from "node:path";
import { serialize, deserialize } from "node:v8";

// One writer per deployment. Serialize Maps and page buffers without JSON inflation.
export async function openStore(env = process.env) {
  const dir = env.CLAIM_DIR || ".claims";
  const pool = env.DATABASE_URL
    ? new pg.Pool({
        connectionString: env.DATABASE_URL,
        max: 2,
        allowExitOnIdle: true,
      })
    : null;
  if (!pool && env.K_SERVICE)
    throw Error("Configure DATABASE_URL for persistent cloud storage");
  const claims = new Map();
  function add(bytes) {
    const c = deserialize(bytes);
    claims.set(c.claim_id, c);
  }
  if (pool) {
    await pool.query(
      "CREATE TABLE IF NOT EXISTS starr_packets(id text PRIMARY KEY, packet bytea NOT NULL)",
    );
    for (const { id } of (await pool.query("SELECT id FROM starr_packets"))
      .rows)
      add(
        (await pool.query("SELECT packet FROM starr_packets WHERE id=$1", [id]))
          .rows[0].packet,
      );
  } else {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    for (const file of await fs.readdir(dir))
      if (file.endsWith(".bin")) add(await fs.readFile(path.join(dir, file)));
  }
  let tail = Promise.resolve();
  function save(c) {
    const bytes = serialize(c),
      id = c.claim_id;
    const task = tail.then(async () => {
      if (pool)
        return pool.query(
          "INSERT INTO starr_packets VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET packet=excluded.packet",
          [id, bytes],
        );
      const file = path.join(dir, id + ".bin");
      await fs.writeFile(file + ".tmp", bytes, { mode: 0o600 });
      await fs.rename(file + ".tmp", file);
    });
    tail = task.catch(() => {});
    return task;
  }
  return { claims, save, kind: pool ? "postgres" : "local" };
}
