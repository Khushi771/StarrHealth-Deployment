import pg from "pg";
import fs from "node:fs/promises";
import path from "node:path";
import { serialize, deserialize } from "node:v8";

// One writer per deployment. Serialize Maps and page buffers without JSON inflation.
// Storage priority:
//   1. Cloud SQL structured env vars (SQL_HOST, SQL_USER, SQL_PASSWORD, SQL_DB_NAME)
//   2. DATABASE_URL if explicitly configured
//   3. Local directory fallback (CLAIM_DIR, default ".claims")
export async function openStore(env = process.env) {
  const dir = env.CLAIM_DIR || ".claims";
  const hasCloudSql = Boolean(
    env.SQL_HOST && env.SQL_USER && env.SQL_PASSWORD && env.SQL_DB_NAME,
  );
  const databaseUrl =
    typeof env.DATABASE_URL === "string" ? env.DATABASE_URL.trim() : "";
  const pool = hasCloudSql
    ? new pg.Pool({
        host: env.SQL_HOST,
        user: env.SQL_USER,
        password: env.SQL_PASSWORD,
        database: env.SQL_DB_NAME,
        max: 10,
        connectionTimeoutMillis: 15000,
        ssl: false,
      })
    : databaseUrl
      ? new pg.Pool({
          connectionString: databaseUrl,
          max: 2,
          allowExitOnIdle: true,
        })
      : null;

  if (pool) {
    pool.on("error", (err) => {
      console.error("Unexpected error on idle SQL pool client:", err);
    });
  }

  const claims = new Map();
  function add(bytes) {
    const c = deserialize(bytes);
    claims.set(c.claim_id, c);
  }

  let loaded = false;
  let loading = null;

  async function ensureLoaded(onLoaded) {
    if (loaded) return;
    if (!pool) {
      loaded = true;
      return;
    }
    if (!loading) {
      loading = (async () => {
        try {
          if (!hasCloudSql && databaseUrl) {
            await pool.query(
              "CREATE TABLE IF NOT EXISTS starr_packets(id text PRIMARY KEY, packet bytea NOT NULL)",
            );
          }
          const { rows } = await pool.query("SELECT id FROM starr_packets");
          for (const { id } of rows) {
            const res = await pool.query(
              "SELECT packet FROM starr_packets WHERE id = $1",
              [id],
            );
            if (res.rows[0]?.packet) add(res.rows[0].packet);
          }
          loaded = true;
          if (onLoaded) onLoaded();
        } catch (error) {
          console.error("Failed to load claims from PostgreSQL:", error);
          throw new Error("Database query failed. Please try again later.", {
            cause: error,
          });
        } finally {
          loading = null;
        }
      })();
    }
    return loading;
  }

  if (!pool) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    for (const file of await fs.readdir(dir))
      if (file.endsWith(".bin")) add(await fs.readFile(path.join(dir, file)));
    loaded = true;
  }

  let tail = Promise.resolve();
  function save(c) {
    const bytes = serialize(c),
      id = c.claim_id;
    const task = tail.then(async () => {
      if (pool) {
        try {
          await pool.query(
            "INSERT INTO starr_packets(id, packet) VALUES($1, $2) ON CONFLICT(id) DO UPDATE SET packet = excluded.packet",
            [id, bytes],
          );
          return;
        } catch (error) {
          console.error("Failed to persist claim to PostgreSQL:", error);
          throw new Error("Database query failed. Please try again later.", {
            cause: error,
          });
        }
      }
      const file = path.join(dir, id + ".bin");
      await fs.writeFile(file + ".tmp", bytes, { mode: 0o600 });
      await fs.rename(file + ".tmp", file);
    });
    tail = task.catch(() => {});
    return task;
  }

  return {
    claims,
    save,
    ensureLoaded,
    kind: pool ? "postgres" : "local",
  };
}
