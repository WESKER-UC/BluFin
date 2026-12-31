import { Client, TablesDB } from "node-appwrite";
import pg from "pg";

// Cached read layer for FoodTrace.
// Frequent reads call this function instead of Supabase directly.
// Cache = one row in Appwrite tablesdb database "foodtrace", table "cache".
// Function variables (set by scripts/setup-appwrite.mjs): DATABASE_URL, APPWRITE_API_KEY.
const TTL_MS = 30000; // refresh from Supabase at most every 30 seconds
const DB = "foodtrace", TABLE = "cache", ROW = "batches";

export default async ({ req, res, log }) => {
  const client = new Client()
    .setEndpoint(process.env.APPWRITE_FUNCTION_API_ENDPOINT)
    .setProject(process.env.APPWRITE_FUNCTION_PROJECT_ID)
    // own server key: anonymous callers' dynamic keys can't write the cache
    .setKey(process.env.APPWRITE_API_KEY || req.headers["x-appwrite-key"]);
  const db = new TablesDB(client);

  // 1) Fresh cache? Return it without touching Supabase.
  try {
    const row = await db.getRow({ databaseId: DB, tableId: TABLE, rowId: ROW });
    if (Date.now() - row.updatedAt < TTL_MS) {
      log("cache hit");
      return res.json(JSON.parse(row.data));
    }
  } catch (e) {
    // no cache row yet - fall through
  }

  // 2) Read all batches with their steps from Supabase (Postgres).
  const sql = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await sql.connect();
  const batches = (await sql.query("SELECT * FROM batches ORDER BY id")).rows;
  const steps = (await sql.query("SELECT * FROM steps ORDER BY id")).rows;
  await sql.end();
  for (const b of batches) {
    b.steps = steps.filter((s) => String(s.batch_id) === String(b.id));
  }
  const payload = JSON.stringify({ batches });

  // 3) Save the cache for next time (upsert = create or update).
  await db.upsertRow({
    databaseId: DB,
    tableId: TABLE,
    rowId: ROW,
    data: { data: payload, updatedAt: Date.now() },
  });
  log("cache refreshed from Supabase");
  return res.json({ batches });
};
