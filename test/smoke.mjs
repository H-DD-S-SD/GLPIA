// Smoke test MCP : démarre le serveur compilé (dist/index.js --stdio) et vérifie
// le handshake stdio, l'enregistrement des 57 outils et l'erreur explicite MISSING_USER_TOKEN.
import { spawn } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline";

const __dirname = dirname(fileURLToPath(import.meta.url));
const serverPath = join(__dirname, "..", "dist", "index.js");

const child = spawn(process.execPath, [serverPath, "--stdio"], {
  env: {
    ...process.env,
    GLPI_URL: "http://127.0.0.1:9", // injoignable : sert uniquement au boot
    GLPI_APP_TOKEN: "t",
    GLPI_EVENT_POLL_INTERVAL: "0",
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

  const expected = [
    // Read (35)
    "glpi_get_instance_info",
    "glpi_whoami",
    "glpi_search_tickets",
    "glpi_get_ticket",
    "glpi_get_ticket_timeline",
    "glpi_get_ticket_followups",
    "glpi_get_ticket_tasks",
    "glpi_get_ticket_solutions",
    "glpi_get_ticket_documents",
    "glpi_get_ticket_validations",
    "glpi_get_ticket_history",
    "glpi_get_ticket_linked_items",
    "glpi_get_ticket_links",
    "glpi_search_knowbase",
    "glpi_get_knowbase_item",
    "glpi_search_problems",
    "glpi_get_problem",
    "glpi_search_changes",
    "glpi_get_change",
    "glpi_search_users",
    "glpi_get_user",
    "glpi_search_groups",
    "glpi_get_group",
    "glpi_search_entities",
    "glpi_search_categories",
    "glpi_search_locations",
    "glpi_search_suppliers",
    "glpi_search_contracts",
    "glpi_search_assets",
    "glpi_get_asset",
    "glpi_get_computer",
    "glpi_get_computer_software",
    "glpi_get_asset_info",
    "glpi_get_user_consumables",
    "glpi_get_search_fields",
    // Events (2)
    "glpi_events_pending",
    "glpi_events_consume",
    // Approval (3)
    "glpi_pending_actions",
    "glpi_cancel_action",
    "glpi_confirm_action",
    // Write 2-phase (17)
    "glpi_create_ticket_plan",
    "glpi_resolve_ticket_plan",
    "glpi_update_ticket_plan",
    "glpi_add_followup_plan",
    "glpi_update_followup_plan",
    "glpi_add_task_plan",
    "glpi_update_task_plan",
    "glpi_add_solution_plan",
    "glpi_add_validation_plan",
    "glpi_update_validation_plan",
    "glpi_assign_ticket_plan",
    "glpi_unassign_ticket_plan",
    "glpi_link_ticket_item_plan",
    "glpi_unlink_ticket_item_plan",
    "glpi_link_tickets_plan",
    "glpi_upload_ticket_document_plan",
    "glpi_delete_ticket_plan",
  ];
  const missing = expected.filter((e) => !names.includes(e));
  if (missing.length || names.length !== expected.length) {
    log(`ATTENDU ${expected.length}, REÇU ${names.length} | MANQUANTS : ${missing.join(", ")}`);
    child.kill();
    process.exit(1);
  }

  // Vérifie que les outils de lecture sont marqués readOnlyHint et pas les plan.
  const ro = new Set(tools.tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name));
  log(`lecture (readOnlyHint) : ${ro.size} outils`);
  const roChecks = ["glpi_whoami", "glpi_search_tickets", "glpi_search_knowbase", "glpi_events_pending", "glpi_pending_actions"];
  const bad = roChecks.filter((c) => !ro.has(c));
  if (bad.length) {
    log(`readOnlyHint manquant : ${bad.join(", ")}`);
    child.kill();
    process.exit(1);
  }

  // Vérifie que glpi_get_instance_info fonctionne sans user_token et que glpi_whoami renvoie MISSING_USER_TOKEN
  const infoRes = await send("tools/call", { name: "glpi_get_instance_info", arguments: {} });
  const infoJson = JSON.parse(infoRes.content?.[0]?.text ?? "{}");
  if (infoJson.session?.active !== false || infoJson.mcp_config?.glpi?.auth_mode !== "per-user-header") {
    log(`glpi_get_instance_info inattendu : ${JSON.stringify(infoJson)}`);
    child.kill();
    process.exit(1);
  }

  const whoamiRes = await send("tools/call", { name: "glpi_whoami", arguments: {} });
  const whoamiJson = JSON.parse(whoamiRes.content?.[0]?.text ?? "{}");
  if (whoamiJson.error !== "MISSING_USER_TOKEN" || whoamiJson.status !== 401) {
    log(`MISSING_USER_TOKEN attendu sur glpi_whoami sans clé, reçu : ${JSON.stringify(whoamiJson)}`);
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

  log("SMOKE TEST OK (57 outils + MISSING_USER_TOKEN)");
  clearTimeout(timeout);
  child.kill();
  process.exit(0);
} catch (e) {
  log("SMOKE TEST FAILED: " + e.message);
  clearTimeout(timeout);
  child.kill();
  process.exit(1);
}
