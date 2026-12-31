// One-time Appwrite setup for FoodTrace (run: node scripts/setup-appwrite.mjs)
// Creates the tablesdb cache database/table and deploys the read-cache function.
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";

const root = path.join(import.meta.dirname, "..");
const require = createRequire(path.join(root, "appwrite-function", "package.json"));
const { Client, TablesDB, Functions, Permission, Role, ID } = require("node-appwrite");

const env = Object.fromEntries(
  readFileSync(path.join(root, ".env"), "utf8")
    .split(/\r?\n/)
    .filter((l) => l.includes("=") && !l.trim().startsWith("#"))
    .map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()])
);

const client = new Client()
  .setEndpoint(env.APPWRITE_ENDPOINT)
  .setProject(env.APPWRITE_PROJECT_ID)
  .setKey(env.APPWRITE_KEY);
const tablesdb = new TablesDB(client);
const functions = new Functions(client);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tolerate409 = async (fn) => {
  try { return await fn(); } catch (e) { if (e.code !== 409) throw e; }
};

// 1) Database + table with inline columns (public: food data is public)
await tolerate409(() => tablesdb.create({ databaseId: "foodtrace", name: "FoodTrace" }));
await tolerate409(() => tablesdb.createTable({
  databaseId: "foodtrace",
  tableId: "cache",
  name: "Cache",
  rowSecurity: false,
  permissions: [
    Permission.read(Role.any()),
    Permission.create(Role.any()),
    Permission.update(Role.any()),
    Permission.delete(Role.any()),
  ],
  columns: [
    { key: "data", type: "mediumtext", required: true },
    { key: "updatedAt", type: "bigint", required: true },
  ],
}));
for (let i = 0; i < 30; i++) {
  const table = await tablesdb.getTable({ databaseId: "foodtrace", tableId: "cache" });
  if ((table.columns ?? []).length >= 2 && table.columns.every((c) => c.status === "available")) break;
  await sleep(1000);
}
console.log("Database + table ready");

// 2) Function on node-22, executable by anyone (public reads).
// node-22 is verified working in this project's region; newer runtimes (e.g. node-26)
// are listed by the API but their executor returns 503 here.
const runtimes = await functions.listRuntimes();
const node = runtimes.runtimes.find((r) => r.$id === "node-22") ||
  runtimes.runtimes.filter((r) => r.$id.startsWith("node-"))
    .sort((a, b) => parseFloat(b.$id.slice(5)) - parseFloat(a.$id.slice(5)))[0];
await tolerate409(() => functions.create({
  functionId: "read-cache",
  name: "FoodTrace read cache",
  runtime: node.$id,
  execute: [Role.any()],
  entrypoint: "index.js",
  logging: true,
}));
const existingVars = (await functions.listVariables({ functionId: "read-cache" })).variables.map((v) => v.key);
for (const [key, value] of [["DATABASE_URL", env.DATABASE_URL], ["APPWRITE_API_KEY", env.APPWRITE_KEY]]) {
  if (!existingVars.includes(key)) {
    await functions.createVariable({ functionId: "read-cache", variableId: ID.unique(), key, value, secret: true });
  }
}
console.log("Function created with runtime " + node.$id);

// 3) Package the code (no node_modules) and deploy
const tgz = path.join(root, "function-code.tar.gz");
execFileSync("tar", ["-czf", tgz, "-C", path.join(root, "appwrite-function"), "index.js", "package.json"]);
const code = new File([readFileSync(tgz)], "code.tar.gz", { type: "application/gzip" });
// commands is required: without it the build skips npm install and the function 503s
const dep = await functions.createDeployment({ functionId: "read-cache", code, activate: true, entrypoint: "index.js", commands: "npm install" });
unlinkSync(tgz);

// 4) Wait for the build to finish, then make sure this deployment is the active one
for (let i = 0; i < 90; i++) {
  const d = await functions.getDeployment({ functionId: "read-cache", deploymentId: dep.$id });
  if (d.status === "ready") break;
  if (d.status === "failed") throw new Error("Build failed: " + JSON.stringify(d));
  await sleep(2000);
}
await functions.updateFunctionDeployment({ functionId: "read-cache", deploymentId: dep.$id });

// 5) Save the function id in .env
let envText = readFileSync(path.join(root, ".env"), "utf8");
envText = envText.replace(/^APPWRITE_FUNCTION_ID=.*$/m, "APPWRITE_FUNCTION_ID=read-cache");
writeFileSync(path.join(root, ".env"), envText);
console.log("Appwrite setup complete. Function ID: read-cache");
