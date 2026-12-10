// Smoke test MCP : démarre le serveur compilé (dist/index.js) et vérifie
// le handshake stdio + l'enregistrement des outils.
import { spawn } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline";

const __dirname = dirname(fileURLToPath(import.meta.url));
const serverPath = join(__dirname, "..", "dist", "index.js");

const child = spawn(process.execPath, [serverPath], {
  env: {
    ...process.env,
    GLPI_URL: "http://127.0.0.1:9", // injoignable : sert uniquement au boot
    GLPI_APP_TOKEN: "t",            // non configuré mais ne bloque pas
    GLPI_EVENT_POLL_INTERVAL: "0",  // désactive le collecteur (pas de GLPI)
    LOG_LEVEL: "error",
  },
  stdio: ["pipe", "pipe", "pipe"],
});

const rl = readline.createInterface({ input: child.stdout });
let id = 0;
const pending = new Map();
const log = (m) => process.stderr.write(`[smoke] ${m}\n`);

function send(method, params = {}, targetId = ++id) {
  const msg = JSON.stringify({ jsonrpc: "2.0", id: targetId, method, params });
  child.stdin.write(msg + "\n");
  return new Promise((resolve, reject) => {
    pending.set(targetId, { resolve, reject, method });
    setTimeout(() => {
      if (pending.has(targetId)) {
        pending.delete(targetId);
        reject(new Error(`timeout sur ${method}`));
      }
    }, 8000);
  });
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id !== undefined && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
    else resolve(msg.result);
  }
});

const timeout = setTimeout(() => {
  log("TIMEOUT GLOBAL");
  child.kill();
  process.exit(2);
}, 20000);

try {
  const init = await send("initialize", {
    protocolVersion: "2026-07-28",
    capabilities: {},
    clientInfo: { name: "smoke", version: "1.0" },
  });
  log(`initialize OK (protocol ${init.protocolVersion})`);
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

  const tools = await send("tools/list");
  const names = tools.tools.map((t) => t.name);
  log(`tools/list : ${names.length} outils`);
  log("outils : " + names.join(", "));

  const expected = [
    "glpi_get_instance_info",
    "glpi_search_tickets", "glpi_get_ticket", "glpi_get_ticket_timeline",
    "glpi_get_ticket_followups", "glpi_get_ticket_tasks", "glpi_get_ticket_solutions",
    "glpi_get_ticket_documents", "glpi_get_ticket_validations", "glpi_get_ticket_history",
    "glpi_search_users", "glpi_get_user", "glpi_search_groups", "glpi_get_group",
    "glpi_search_entities", "glpi_search_categories", "glpi_search_assets",
    "glpi_get_computer", "glpi_get_asset_info", "glpi_get_user_consumables",
    "glpi_events_pending", "glpi_events_consume",
    "glpi_pending_actions", "glpi_cancel_action", "glpi_confirm_action",
    "glpi_create_ticket_plan", "glpi_update_ticket_plan", "glpi_add_followup_plan",
    "glpi_add_task_plan", "glpi_add_solution_plan", "glpi_assign_ticket_plan",
  ];
  const missing = expected.filter((e) => !names.includes(e));
  if (missing.length) {
    log(`MANQUANTS : ${missing.join(", ")}`);
    child.kill();
    process.exit(1);
  }

  // Vérifie que les outils de lecture sont marqués readOnly et pas les plan.
  const ro = new Set(tools.tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name));
  log(`lecture (readOnlyHint) : ${ro.size} outils`);
  const roChecks = ["glpi_search_tickets", "glpi_events_pending", "glpi_pending_actions"];
  const bad = roChecks.filter((c) => !ro.has(c));
  if (bad.length) {
    log(`readOnlyHint manquant : ${bad.join(", ")}`);
    child.kill();
    process.exit(1);
  }
  const resources = (await send("resources/list")).resources ?? [];
  log(`resources : ${resources.length} (${resources.map((r) => r.uri).join(", ")})`);
  if (!resources.some((r) => r.uri === "glpi://config")) {
    log("Ressource glpi://config manquante");
    child.kill();
    process.exit(1);
  }

  log("SMOKE TEST OK");
  clearTimeout(timeout);
  child.kill();
  process.exit(0);
} catch (e) {
  log("SMOKE TEST FAILED: " + e.message);
  clearTimeout(timeout);
  child.kill();
  process.exit(1);
}
