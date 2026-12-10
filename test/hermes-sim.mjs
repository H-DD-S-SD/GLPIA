// Test « comme Hermes » : stdio vers dist/index.js avec les variables
// d'environnement configurées (.env ou shell) contre une instance GLPI réelle.
// Ne contient aucun secret en dur : exige GLPI_URL + GLPI_APP_TOKEN + GLPI_USER_TOKEN.
import { spawn } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline";
import "dotenv/config";

const __dirname = dirname(fileURLToPath(import.meta.url));
const glpiUrl = process.env.GLPI_URL;
const appToken = process.env.GLPI_APP_TOKEN;
const userToken = process.env.GLPI_USER_TOKEN;
const assetQuery = process.env.GLPI_TEST_ASSET_QUERY || process.argv[2] || "";

if (!glpiUrl || !appToken || !userToken) {
  console.error("Définissez GLPI_URL, GLPI_APP_TOKEN et GLPI_USER_TOKEN (via .env ou l'environnement).");
  process.exit(2);
}

const child = spawn(process.execPath, [join(__dirname, "..", "dist", "index.js")], {
  env: {
    ...process.env,
    GLPI_URL: glpiUrl,
    GLPI_APP_TOKEN: appToken,
    GLPI_USER_TOKEN: userToken,
    GLPI_EVENT_POLL_INTERVAL: "0",
    LOG_LEVEL: "error",
  },
  stdio: ["pipe", "pipe", "pipe"],
});

const rl = readline.createInterface({ input: child.stdout });
let id = 0;
const pending = new Map();

function send(method, params = {}) {
  const targetId = ++id;
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: targetId, method, params }) + "\n");
  return new Promise((resolve, reject) => {
    pending.set(targetId, { resolve, reject });
    setTimeout(() => {
      if (pending.has(targetId)) {
        pending.delete(targetId);
        reject(new Error("timeout " + method));
      }
    }, 30000);
  });
}

rl.on("line", (l) => {
  if (!l.trim()) return;
  let m;
  try {
    m = JSON.parse(l);
  } catch {
    return;
  }
  if (m.id !== undefined && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    m.error ? reject(new Error(JSON.stringify(m.error).slice(0, 300))) : resolve(m.result);
  }
});

async function call(name, args = {}) {
  const r = await send("tools/call", { name, arguments: args });
  const t = r.content?.find((c) => c.type === "text")?.text ?? "";
  try {
    return JSON.parse(t);
  } catch {
    return { raw: t, isError: Boolean(r.isError) };
  }
}

await send("initialize", {
  protocolVersion: "2026-07-28",
  capabilities: {},
  clientInfo: { name: "hermes-sim", version: "2.0" },
});
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

console.log("== TEST 1 : glpi_get_instance_info ==");
console.log(JSON.stringify(await call("glpi_get_instance_info"), null, 2).slice(0, 800));

console.log("\n== TEST 2 : glpi_search_tickets (5 derniers) ==");
console.log(JSON.stringify(await call("glpi_search_tickets", { limit: 5 }), null, 2).slice(0, 900));

if (assetQuery) {
  console.log(`\n== TEST 3 : glpi_get_asset_info('${assetQuery}') ==`);
  console.log(JSON.stringify(await call("glpi_get_asset_info", { query: assetQuery }), null, 2).slice(0, 1200));
}

console.log("\n== TEST 4 : glpi_events_pending (collecte 0 => vide) ==");
console.log(JSON.stringify(await call("glpi_events_pending", { limit: 5 })).slice(0, 200));

console.log("\n== TEST 5 : écriture SANS confirmation intermédiaire impossible ==");
console.log(
  JSON.stringify(
    await call("glpi_confirm_action", { pending_id: "00000000-0000-4000-8000-000000000000" }),
  ).slice(0, 240),
);

child.kill();
console.log("\nTESTS HERMES-SIM TERMINÉS");
