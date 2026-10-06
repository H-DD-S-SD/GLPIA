// Test "comme Hermes" : stdio vers dist/index.js avec l'env de la config,
// appels réels d'outils de lecture contre le vrai GLPI.
import { spawn } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline";

const __dirname = dirname(fileURLToPath(import.meta.url));
const child = spawn(process.execPath, [join(__dirname, "..", "dist", "index.js")], {
  env: {
    GLPI_URL: "https://glpi.car-lovers.com",
    GLPI_VERSION: "10",
    GLPI_APP_TOKEN: process.env.GLPIA_APP || "gPVwm3BI9oJWjLmgYYGxQeIBhnBGWUJQ1aHiVEEs",
    GLPI_USER_TOKEN: process.env.GLPIA_USER || "xKaxJ3KRYB1Bzj7wEL1vChMajTfZKkWEwln7WdOT",
    GLPI_VERIFY_TLS: "false",
    GLPI_EVENT_POLL_INTERVAL: "0", // pas de polling pendant le test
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
    setTimeout(() => { if (pending.has(targetId)) { pending.delete(targetId); reject(new Error("timeout " + method)); } }, 30000);
  });
}
rl.on("line", (l) => {
  if (!l.trim()) return;
  let m; try { m = JSON.parse(l); } catch { return; }
  if (m.id !== undefined && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    m.error ? reject(new Error(JSON.stringify(m.error).slice(0, 300))) : resolve(m.result);
  }
});
async function call(name, args) {
  const r = await send("tools/call", { name, arguments: args });
  const t = r.content?.find((c) => c.type === "text")?.text ?? "";
  return JSON.parse(t);
}

await send("initialize", { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "hermes-sim", version: "1.0" } });
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

console.log("== TEST 1 : glpi_search_tickets (5 derniers) ==");
const t1 = await call("glpi_search_tickets", { limit: 5 });
console.log(JSON.stringify(t1, null, 1).slice(0, 900));

console.log("\n== TEST 2 : glpi_get_asset_info('C82Q9H4') ==");
const t2 = await call("glpi_get_asset_info", { query: "C82Q9H4" });
console.log(JSON.stringify(t2, null, 1).slice(0, 1200));

console.log("\n== TEST 3 : glpi_events_pending (collecte 0 => vide) ==");
const t3 = await call("glpi_events_pending", { limit: 5 });
console.log(JSON.stringify(t3).slice(0, 200));

console.log("\n== TEST 4 : écriture SANS confirmation intermédiaire impossible ==");
const t4 = await call("glpi_confirm_action", { action_id: "inexistant" });
console.log(JSON.stringify(t4).slice(0, 200));

child.kill();
console.log("\nTESTS HERMES-SIM TERMINÉS");
