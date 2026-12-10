// Test d'intégration : serveur MCP réel + faux serveur GLPI (HTTP).
// Vérifie le flux de confirmation en 2 temps :
//   1) glpi_add_followup_plan  -> pending_confirmation, AUCUN appel d'écriture GLPI
//   2) glpi_confirm_action     -> l'écriture GLPI est réellement appelée
//   3) plan puis cancel        -> aucune mutation GLPI
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline";

const __dirname = dirname(fileURLToPath(import.meta.url));
const serverPath = join(__dirname, "..", "dist", "index.js");
const log = (m) => process.stderr.write(`[itg] ${m}\n`);

// ===== FAUX GLPI =====
const hits = []; // {method, path, body?}
const TICKET = { id: 123, name: "Impossible d'imprimer", status: 3, priority: 3, urgency: 3, impact: 3, type: 1, users_id_assign: null, users_id_recipient: 1, date_mod: "2026-09-28T10:00:00" };
const SEARCHOPTS = { 2:{id:2,field:"id"}, 5:{id:5,field:"name",name:"Titre"}, 12:{id:12,field:"status",name:"Statut"}, 10:{id:10,field:"priority",name:"Priorité"}, 4:{id:4,field:"date_mod"}, 7:{id:7,field:"itilcategories_id"}, 14:{id:14,field:"type"} };

const glpi = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const path = decodeURIComponent(req.url ?? "");
    hits.push({ method: req.method, path, body: body || undefined });
    const send = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.method === "POST" && path.endsWith("/initSession")) return send(200, { session_token: "tok" });
    if (req.method === "GET" && path.startsWith("/apirest.php/User/1")) return send(200, { id: 1, name: "rdupont", firstname: "Robin", realname: "DUPONT" });
    if (req.method === "GET" && path.startsWith("/apirest.php/Ticket/123/")) return send(200, []);
    if (req.method === "GET" && path.startsWith("/apirest.php/listSearchOptions/")) return send(200, SEARCHOPTS);
    if (req.method === "GET" && /\/apirest\.php\/Ticket\/123(\?|$)/.test(path)) return send(200, TICKET);
    if (req.method === "POST" && path.endsWith("/ITILFollowup")) {
      return send(201, [{ id: 999 }]);
    }
    if (req.method === "GET" && path.endsWith("/Ticket/123")) return send(200, TICKET);
    send(404, { error: { message: "not found: " + path } });
  });
});

await new Promise((r) => glpi.listen(0, "127.0.0.1", r));
const port = glpi.address().port;
log(`Faux GLPI sur 127.0.0.1:${port}`);

// ===== LANCE GLPIA =====
const child = spawn(process.execPath, [serverPath], {
  env: {
    ...process.env,
    GLPI_URL: `http://127.0.0.1:${port}`,
    GLPI_VERSION: "10",
    GLPI_APP_TOKEN: "app",
    GLPI_USER_TOKEN: "user",
    GLPI_READONLY: "false",
    GLPI_EVENT_POLL_INTERVAL: "0",
    LOG_LEVEL: "error",
  },
  stdio: ["pipe", "pipe", "pipe"],
});
const rl = readline.createInterface({ input: child.stdout });
let id = 0;
const pending = new Map();
function send(method, params = {}, targetId = ++id) {
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: targetId, method, params }) + "\n");
  return new Promise((resolve, reject) => {
    pending.set(targetId, { resolve, reject });
    setTimeout(() => { if (pending.has(targetId)) { pending.delete(targetId); reject(new Error(`timeout ${method}`)); } }, 8000);
  });
}
rl.on("line", (l) => {
  if (!l.trim()) return;
  const m = JSON.parse(l);
  if (m.id !== undefined && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
  }
});

async function callTool(name, args) {
  const r = await send("tools/call", { name, arguments: args });
  const text = r.content?.find((c) => c.type === "text")?.text ?? "";
  return JSON.parse(text);
}

const hardTimeout = setTimeout(() => { log("TIMEOUT GLOBAL"); child.kill(); glpi.close(); process.exit(2); }, 20000);

try {
  await send("initialize", { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "itg", version: "1.0" } });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

  // --- 0) Résolution des identifiants + normalisation LLM + cache de lecture ---
  const t1 = await callTool("glpi_get_ticket", { ticket_id: 123 });
  log("ticket : recipient=" + JSON.stringify(t1.recipient) + " | status=" + JSON.stringify(t1.status));
  if (t1.recipient?.id !== 1) throw new Error("l'identifiant recipient a disparu : " + JSON.stringify(t1.recipient));
  if (t1.recipient?.name !== "rdupont (Robin DUPONT)") {
    throw new Error("identifiant utilisateur non résolu : " + JSON.stringify(t1.recipient));
  }
  if (t1.status?.id !== 3 || t1.status?.label !== "En cours") {
    throw new Error("statut non normalisé : " + JSON.stringify(t1.status));
  }
  await callTool("glpi_get_ticket", { ticket_id: 123 }); // seconde lecture : doit venir du cache
  const ticketGets = hits.filter((h) => /\/apirest\.php\/Ticket\/123(\?|$)/.test(h.path)).length;
  log("GET /Ticket/123 pour 2 lectures (attendu : 1 grâce au cache) : " + ticketGets);
  if (ticketGets !== 1) throw new Error("cache de lecture inopérant (appels=" + ticketGets + ")");

  // --- 1) Plan un suivi ---
  const plan = await callTool("glpi_add_followup_plan", { ticket_id: 123, content: "Bonjour, nous avons effectué les vérifications." });
  log("plan status: " + plan.status + " | summary: " + plan.summary);
  if (plan.status !== "pending_confirmation" || !plan.pending_id) throw new Error("plan ne produit pas pending_confirmation");
  const pendingId = plan.pending_id;
  // À ce stade : aucune POST d'écriture GLPI (seulement GET du ticket + initSession).
  const postWrites = hits.filter((h) => h.method === "POST" && !h.path.endsWith("/initSession"));
  log("écritures GLPI après plan (doit être 0) : " + postWrites.length);
  if (postWrites.length !== 0) throw new Error("LE PLAN A DÉCLENCHÉ UNE ÉCRITURE GLPI !" + JSON.stringify(postWrites));

  // --- 2) Confirmer -> mutation réelle ---
  const conf = await callTool("glpi_confirm_action", { pending_id: pendingId });
  log("confirm result: " + JSON.stringify(conf));
  const fupPost = hits.find((h) => h.method === "POST" && h.path.endsWith("/ITILFollowup"));
  if (!fupPost) throw new Error("AUCUNE écriture GLPI après confirmation !");
  const sentBody = JSON.parse(fupPost.body || "{}");
  log("suivi envoyé à GLPI : " + JSON.stringify(sentBody));
  if (!Array.isArray(sentBody.input)) throw new Error("le corps envoyé à GLPI n'est pas enveloppé dans input : " + JSON.stringify(sentBody));
  if (!String(sentBody.input[0].content).includes("vérifications")) throw new Error("contenu du suivi incorrect");
  if (sentBody.input[0].is_private !== false) throw new Error("is_private attendu à false");
  if (Number(sentBody.input[0].items_id) !== 123 || sentBody.input[0].itemtype !== "Ticket") {
    throw new Error("rattachement du suivi incorrect : " + JSON.stringify(sentBody.input[0]));
  }

  // --- 3) plan + cancel -> aucune mutation ---
  const plan2 = await callTool("glpi_add_followup_plan", { ticket_id: 123, content: "À annuler" });
  const cancel = await callTool("glpi_cancel_action", { pending_id: plan2.pending_id });
  log("cancel: " + JSON.stringify(cancel));
  const fupPosts = hits.filter((h) => h.method === "POST" && h.path.endsWith("/ITILFollowup")).length;
  if (fupPosts !== 1) throw new Error("cancel n'a pas empêché l'écriture (count=" + fupPosts + ")");

  log("INTEGRATION OK : confirmation en 2 temps fonctionnelle, pas de mutation sans confirmation");
  clearTimeout(hardTimeout);
  child.kill();
  glpi.close();
  process.exit(0);
} catch (e) {
  log("INTEGRATION FAILED: " + e.message);
  clearTimeout(hardTimeout);
  child.kill();
  glpi.close();
  process.exit(1);
}
