// Test LIVE EXHAUSTIF de GLPIA contre l'instance GLPI de test (homelab, CT106).
// Exerce LES 25 OUTILS via le vrai serveur MCP (dist/index.js) :
//   - outils de LECTURE : appel réel, résultat non vide / non erreur
//   - outils d'ECRITURE (staging 2 phases) : plan -> confirm -> relecture -> purge
//   - outils de file d'actions et d'événements : plan/cancel/confirm/events
// Ne touche JAMAIS la prod : l'URL vient du fichier d'accès de test.
//
// Usage : node test/all-tools-homelab.mjs [--mode=v1|v11|v2|all]
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const ACCESS_FILE =
  process.env.GLPIA_TEST_ACCESS_FILE ?? "C:/Users/robin.savouret/AppData/Local/hermes/glpi-test-acces.txt";

const raw = readFileSync(ACCESS_FILE, "utf8");
const pick = (label) => {
  const m = raw.match(new RegExp(label + "\\s*[:=]\\s*\\**([A-Za-z0-9+/=_.-]{4,})"));
  return m ? m[1] : "";
};
const adminM = raw.match(/\*\*([a-z0-9._-]+)\s*\/\s*([^*\s]+)\*\*\s*—/);
const ACCESS = {
  base: (raw.match(/http:\/\/10\.0\.255\.\d+/) ?? [""])[0],
  appToken: pick("App-Token"),
  userToken: pick("user_token"),
  clientId: pick("client_id"),
  clientSecret: pick("client_secret"),
  adminLogin: adminM ? adminM[1] : "",
  adminPassword: adminM ? adminM[2] : "",
};
if (!ACCESS.base || !ACCESS.appToken || !ACCESS.userToken) {
  throw new Error(`Fichier d'accès illisible ou incomplet : ${ACCESS_FILE}`);
}
console.log(`Instance de test : ${ACCESS.base} (jetons lus, non affichés)`);

// NOTE : le projet contient un .env (jetons de PROD) charge par "dotenv/config".
// dotenv n'ecrase pas une variable DEJA definie, mais il REMPLIT celles qu'on omet.
// On force donc explicitement CHAQUE variable d'auth pour ne jamais retomber sur la prod.
const A = ACCESS.appToken;
const MODES = {
  v1: { label: "v1 legacy /apirest.php — user_token r.savouret (GLPI_VERSION=10)", env: { GLPI_URL: ACCESS.base, GLPI_VERSION: "10", GLPI_APP_TOKEN: A, GLPI_USER_TOKEN: ACCESS.userToken, GLPI_USERNAME: "", GLPI_PASSWORD: "" } },
  v1admin: { label: "v1 legacy /apirest.php — compte Super-Admin (login/mdp)", env: { GLPI_URL: ACCESS.base, GLPI_VERSION: "10", GLPI_APP_TOKEN: A, GLPI_USER_TOKEN: "", GLPI_USERNAME: ACCESS.adminLogin, GLPI_PASSWORD: ACCESS.adminPassword } },
  v11admin: { label: "v1 /api.php/v1 — compte Super-Admin (login/mdp)", env: { GLPI_URL: ACCESS.base, GLPI_VERSION: "11", GLPI_APP_TOKEN: A, GLPI_USER_TOKEN: "", GLPI_USERNAME: ACCESS.adminLogin, GLPI_PASSWORD: ACCESS.adminPassword } },
  v11: { label: "v1 /api.php/v1 — user_token r.savouret (GLPI_VERSION=11)", env: { GLPI_URL: ACCESS.base, GLPI_VERSION: "11", GLPI_APP_TOKEN: A, GLPI_USER_TOKEN: ACCESS.userToken, GLPI_USERNAME: "", GLPI_PASSWORD: "" } },
  v2: { label: "v2 OAuth2 /api.php/v2 (GLPI_API_V2=1)", env: { GLPI_URL: ACCESS.base, GLPI_VERSION: "11", GLPI_APP_TOKEN: A, GLPI_USER_TOKEN: "", GLPI_USERNAME: "", GLPI_PASSWORD: "", GLPI_API_V2: "1", GLPI_OAUTH_CLIENT_ID: ACCESS.clientId, GLPI_OAUTH_CLIENT_SECRET: ACCESS.clientSecret, GLPI_OAUTH_TOKEN_URL: `${ACCESS.base}/api.php/v2.3/token` } },
};

// ---------- pilote MCP (stdio JSON-RPC) ----------
function startServer(extraEnv) {
  const env = { ...process.env, ...extraEnv, GLPI_EVENT_POLL_INTERVAL: "0", LOG_LEVEL: "error" };
  const child = spawn(process.execPath, [join(root, "dist", "index.js")], { env, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  let seq = 0;
  let buf = "";
  let errText = "";
  child.stdout.on("data", (d) => {
    buf += d.toString();
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.id !== undefined && pending.has(m.id)) {
        const { resolve, reject } = pending.get(m.id);
        pending.delete(m.id);
        m.error ? reject(new Error(JSON.stringify(m.error).slice(0, 300))) : resolve(m.result);
      }
    }
  });
  child.stderr.on("data", (d) => { errText += d.toString(); });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout (${method}) ${errText.slice(0, 200)}`)); }, 30000);
      pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const call = async (name, args = {}) => {
    const r = await send("tools/call", { name, arguments: args });
    const t = r.content?.find((c) => c.type === "text")?.text ?? "";
    try { return JSON.parse(t); } catch { throw new Error(t.replace(/\s+/g, " ").slice(0, 260)); }
  };
  return { child, send, call, stderrText: () => errText };
}
async function adminPurge(ticketId) {
  const h = { "App-Token": ACCESS.appToken, "Content-Type": "application/json" };
  const init = await fetch(`${ACCESS.base}/apirest.php/initSession`, { method: "POST", headers: h, body: JSON.stringify({ login: ACCESS.adminLogin, password: ACCESS.adminPassword }) });
  if (!init.ok) return `initSession admin HTTP ${init.status}`;
  const { session_token } = await init.json();
  const hp = { "App-Token": ACCESS.appToken, "Session-Token": session_token };
  const del = await fetch(`${ACCESS.base}/apirest.php/Ticket/${ticketId}?force_purge=1`, { method: "DELETE", headers: hp });
  const body = (await del.text()).slice(0, 120);
  return del.ok ? `purgé (HTTP ${del.status})` : `HTTP ${del.status} ${body}`;
}

const STAMP = `[TEST GLPIA TOOLS ${new Date().toISOString().replace(/[:.]/g, "-")}]`;

async function runMode(key) {
  const mode = MODES[key];
  console.log(`\n================ ${mode.label} ================`);
  const { child, send, call, stderrText } = startServer(mode.env);
  const results = [];
  const step = async (name, fn) => {
    try { const detail = await fn(); results.push([name, "OK", detail ?? ""]); console.log(`  OK    ${name}${detail ? " — " + detail : ""}`); }
    catch (e) { results.push([name, "ECHEC", e.message.slice(0, 200)]); console.log(`  ECHEC ${name} — ${e.message.slice(0, 200)}`); }
  };
  let ticketId = null;
  try {
    try {
      await send("initialize", { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "all-tools", version: "1" } });
    } catch (e) {
      if (/GLPI_API_V2|api HL/i.test(e.message + stderrText())) {
        child.kill();
        return { key, label: mode.label, results, unsupported: "API HL v2 non supportée (refus explicite au démarrage)" };
      }
      throw e;
    }
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    // ---- les 26 outils doivent être présents ----
    const tl = await send("tools/list", {});
    const names = (tl.tools ?? []).map((t) => t.name).sort();
    await step(`inventaire : ${names.length} outils exposés`, async () => {
      if (names.length !== 26) throw new Error(`attendu 26, trouvé ${names.length}`);
      return names.join(", ");
    });

    // ================= LECTURE (aucune écriture) =================
    await step("LECTURE glpi_get_instance_info (où suis-je ?)", async () => {
      const info = await call("glpi_get_instance_info", {});
      if (!info || !info.instance || !info.fingerprint) throw new Error("structure incomplète");
      if (typeof info.fingerprint.tickets !== "number") throw new Error("empreinte tickets absente");
      if (info.instance.url !== ACCESS.base) throw new Error(`mauvaise instance : ${info.instance.url}`);
      return `url=${info.instance.url} glpi=${info.instance.glpi_version} api=${info.instance.api_prefix} login=${info.session?.login} tickets=${info.fingerprint.tickets}`;
    });
    await step("LECTURE glpi_search_tickets", async () => {
      const rows = await call("glpi_search_tickets", { limit: 3 });
      const arr = Array.isArray(rows) ? rows : rows.data;
      if (!Array.isArray(arr)) throw new Error("réponse non tableau");
      return `${arr.length} ligne(s)`;
    });
    await step("LECTURE glpi_search_users", async () => {
      const rows = await call("glpi_search_users", { query: "savouret", limit: 5 });
      const arr = Array.isArray(rows) ? rows : rows.data;
      if (!Array.isArray(arr) || arr.length === 0) throw new Error("aucun utilisateur 'savouret'");
      return `${arr.length} utilisateur(s)`;
    });
    await step("LECTURE glpi_get_user", async () => {
      const u = await call("glpi_get_user", { id: 7 });
      if (!u || !u.name) throw new Error("fiche vide");
      return `id=7 login=${u.name} auths_id_name=${u.auths_id_name ?? "-"} user_dn=${u.user_dn ?? "-"}`;
    });
    await step("LECTURE glpi_search_entities", async () => {
      const r = await call("glpi_search_entities", { limit: 5 });
      const arr = Array.isArray(r) ? r : r.data;
      if (!Array.isArray(arr)) throw new Error("réponse non tableau");
      return `${arr.length} entité(s)`;
    });
    await step("LECTURE glpi_search_groups", async () => {
      const r = await call("glpi_search_groups", { limit: 5 });
      const arr = Array.isArray(r) ? r : r.data;
      if (!Array.isArray(arr)) throw new Error("réponse non tableau");
      return `${arr.length} groupe(s)`;
    });
    await step("LECTURE glpi_search_categories", async () => {
      const r = await call("glpi_search_categories", { limit: 5 });
      const arr = Array.isArray(r) ? r : r.data;
      if (!Array.isArray(arr)) throw new Error("réponse non tableau");
      return `${arr.length} catégorie(s)`;
    });
    await step("LECTURE glpi_search_assets (Computer)", async () => {
      const r = await call("glpi_search_assets", { itemtype: "Computer", limit: 5 });
      const arr = Array.isArray(r) ? r : r.data;
      if (!Array.isArray(arr)) throw new Error("réponse non tableau");
      return `${arr.length} poste(s)`;
    });
    await step("LECTURE glpi_get_asset_info", async () => {
      // on prend un poste réel renvoyé par search_assets, sinon on signale
      const r = await call("glpi_search_assets", { itemtype: "Computer", limit: 1 });
      const arr = Array.isArray(r) ? r : r.data;
      const first = arr[0];
      const key = first?.name ?? first?.["1"] ?? first?.serial ?? first?.["5"];
      if (!key) return "aucun poste sur l'instance — test non applicable";
      const info = await call("glpi_get_asset_info", { query: String(key) });
      if (!info || !info.computer) throw new Error("fiche poste vide");
      return `poste ${key} résolu (user=${info.user?.name ?? "-"})`;
    });
    await step("LECTURE glpi_get_user_consumables", async () => {
      const r = await call("glpi_get_user_consumables", { user_id: 7, include_devices: true });
      if (r === undefined || r === null) throw new Error("réponse vide");
      const n = Array.isArray(r) ? r.length : (r.consumables?.length ?? 0);
      return `${n} consommable(s) donné(s)`;
    });
    await step("LECTURE glpi_pending_actions", async () => {
      const r = await call("glpi_pending_actions", {});
      if (!Array.isArray(r)) throw new Error("réponse non tableau");
      return `${r.length} action(s) en attente`;
    });
    await step("LECTURE glpi_events_pending", async () => {
      const r = await call("glpi_events_pending", { limit: 10 });
      if (!Array.isArray(r)) throw new Error("réponse non tableau");
      return `${r.length} événement(s)`;
    });

    // ================= ÉCRITURE : CRÉATION =================
    await step("ECRITURE glpi_create_ticket_plan (plan)", async () => {
      const plan = await call("glpi_create_ticket_plan", { name: `${STAMP} ticket complet`, content: "Test exhaustif GLPIA — sera purgé.", type: "incident", urgency: 3, priority: 3 });
      if (plan.status !== "pending_approval" || !plan.action_id) throw new Error(`plan inattendu : ${JSON.stringify(plan).slice(0, 140)}`);
      return `action_id présent, statut=${plan.status}`;
    });
    // on récupère l'action_id : on rejoue proprement le plan pour le garder en variable
    let createActionId = null;
    await step("ECRITURE glpi_create_ticket_plan -> glpi_confirm_action", async () => {
      const plan = await call("glpi_create_ticket_plan", { name: `${STAMP} ticket complet`, content: "Test exhaustif GLPIA — sera purgé.", type: "incident", urgency: 3 });
      createActionId = plan.action_id;
      const done = await call("glpi_confirm_action", { action_id: plan.action_id });
      const id = Array.isArray(done.result) ? done.result[0]?.id : done.result?.id;
      if (!id) throw new Error(`pas d'id : ${JSON.stringify(done).slice(0, 140)}`);
      ticketId = Number(id);
      return `ticket #${ticketId} créé`;
    });
    // on annule l'action de la première étape pour tester cancel proprement
    await step("ECRITURE glpi_cancel_action (annule une action planifiée)", async () => {
      const plan = await call("glpi_create_ticket_plan", { name: `${STAMP} à annuler`, content: "Ne doit jamais exister." });
      const r = await call("glpi_cancel_action", { action_id: plan.action_id });
      if (!r.cancelled) throw new Error("annulation non confirmée");
      const confirm = await call("glpi_confirm_action", { action_id: plan.action_id }).then(() => "ERREUR: confirmée alors qu'annulée").catch((e) => "refusée comme attendu");
      return `annulée, puis confirm ${confirm}`;
    });

    // ================= ÉCRITURE : SUIVIS / NOTE PRIVÉE =================
    await step("ECRITURE glpi_add_followup_plan (suivi public)", async () => {
      if (!ticketId) throw new Error("pas de ticket");
      const plan = await call("glpi_add_followup_plan", { ticket_id: ticketId, content: `${STAMP} suivi public`, is_private: false });
      if (!plan.action_id) throw new Error("pas d'action_id");
      const done = await call("glpi_confirm_action", { action_id: plan.action_id });
      const id = Array.isArray(done.result) ? done.result[0]?.id : done.result?.id;
      return `suivi #${id ?? "?"}`;
    });
    await step("ECRITURE glpi_add_followup_plan (note PRIVÉE)", async () => {
      if (!ticketId) throw new Error("pas de ticket");
      const plan = await call("glpi_add_followup_plan", { ticket_id: ticketId, content: `${STAMP} note privee`, is_private: true });
      if (!/note priv/i.test(plan.detail ?? "")) throw new Error(`résumé ne signale pas la note privée : ${(plan.detail ?? "").slice(0, 110)}`);
      const done = await call("glpi_confirm_action", { action_id: plan.action_id });
      const id = Array.isArray(done.result) ? done.result[0]?.id : done.result?.id;
      return `note privée #${id ?? "?"}`;
    });

    // ================= ECRITURE : AFFECTATION =================
    await step("ECRITURE glpi_assign_ticket_plan (technicien)", async () => {
      if (!ticketId) throw new Error("pas de ticket");
      const plan = await call("glpi_assign_ticket_plan", { ticket_id: ticketId, users_id: [2], type: "assignee" });
      if (!plan.action_id) throw new Error("pas d'action_id");
      await call("glpi_confirm_action", { action_id: plan.action_id });
      const t = await call("glpi_get_ticket", { id: ticketId });
      if (Number(t.status) < 2) throw new Error(`statut non passé à Affecté : ${t.status}`);
      return `assigné, statut=${t.status}`;
    });

    // ================= ECRITURE : MISE À JOUR =================
    await step("ECRITURE glpi_update_ticket_plan (priorité 5)", async () => {
      if (!ticketId) throw new Error("pas de ticket");
      const plan = await call("glpi_update_ticket_plan", { id: ticketId, fields: { priority: 5 } });
      if (!plan.action_id) throw new Error("pas d'action_id");
      if (!/priorit/i.test(plan.detail ?? "")) throw new Error(`diff sans libellé de priorité : ${(plan.detail ?? "").slice(0, 110)}`);
      await call("glpi_confirm_action", { action_id: plan.action_id });
      const t = await call("glpi_get_ticket", { id: ticketId });
      if (Number(t.priority) !== 5) throw new Error(`priorité non appliquée : ${t.priority}`);
      return `priorité=5 confirmée`;
    });

    // ================= ECRITURE : SOLUTION =================
    await step("ECRITURE glpi_add_solution_plan (résolution)", async () => {
      if (!ticketId) throw new Error("pas de ticket");
      const plan = await call("glpi_add_solution_plan", { ticket_id: ticketId, content: `${STAMP} solution de test`, status: "solved" });
      if (!plan.action_id) throw new Error("pas d'action_id");
      await call("glpi_confirm_action", { action_id: plan.action_id });
      const t = await call("glpi_get_ticket", { id: ticketId });
      if (Number(t.status) !== 5) throw new Error(`statut non passé à Résolu : ${t.status}`);
      return `résolu, statut=${t.status}`;
    });

    // ================= RELECTURES =================
    await step("LECTURE glpi_get_ticket (détail)", async () => {
      if (!ticketId) throw new Error("pas de ticket");
      const t = await call("glpi_get_ticket", { id: ticketId });
      if (!t || !t.name) throw new Error("détail vide");
      return `#${ticketId} statut=${t.status} priorité=${t.priority}`;
    });
    await step("LECTURE glpi_get_ticket_timeline", async () => {
      if (!ticketId) throw new Error("pas de ticket");
      const tl = await call("glpi_get_ticket_timeline", { id: ticketId });
      if (!Array.isArray(tl)) throw new Error("réponse non tableau");
      const fups = tl.filter((x) => x.kind === "followup");
      const priv = fups.filter((x) => Number(x.is_private) === 1);
      if (fups.length < 2) throw new Error(`suivis attendus >=2, trouvé ${fups.length}`);
      if (priv.length < 1) throw new Error("note privée absente");
      return `${tl.length} élément(s), ${fups.length} suivi(s) dont ${priv.length} privé(s)`;
    });
    await step("LECTURE glpi_get_ticket_followups", async () => {
      if (!ticketId) throw new Error("pas de ticket");
      const rows = await call("glpi_get_ticket_followups", { id: ticketId });
      const priv = rows.filter((r) => Number(r.is_private) === 1);
      if (priv.length !== 1) throw new Error(`attendu 1 privé, trouvé ${priv.length}`);
      return `${rows.length} suivi(s), 1 privé`;
    });
    await step("LECTURE glpi_get_ticket_solutions", async () => {
      if (!ticketId) throw new Error("pas de ticket");
      const rows = await call("glpi_get_ticket_solutions", { id: ticketId });
      if (!Array.isArray(rows) || rows.length < 1) throw new Error("solution absente");
      return `${rows.length} solution(s)`;
    });
    await step("LECTURE glpi_get_ticket_tasks", async () => {
      if (!ticketId) throw new Error("pas de ticket");
      const rows = await call("glpi_get_ticket_tasks", { id: ticketId });
      if (!Array.isArray(rows)) throw new Error("réponse non tableau");
      return `${rows.length} tâche(s)`;
    });
    await step("LECTURE glpi_get_ticket_history", async () => {
      if (!ticketId) throw new Error("pas de ticket");
      const rows = await call("glpi_get_ticket_history", { id: ticketId });
      if (!Array.isArray(rows) || rows.length < 1) throw new Error("historique vide");
      return `${rows.length} entrée(s)`;
    });

    // ================= EVENEMENTS =================
    await step("EVENEMENTS glpi_events_pending + consume", async () => {
      const before = await call("glpi_events_pending", { limit: 20 });
      const ids = before.map((e) => e.id).filter((x) => x !== undefined);
      if (ids.length === 0) return "aucun événement à consommer";
      const r = await call("glpi_events_consume", { ids: ids.slice(0, 10) });
      if (typeof r.consumed !== "number") throw new Error(`réponse consume inattendue : ${JSON.stringify(r).slice(0, 110)}`);
      const after = await call("glpi_events_pending", { limit: 20 });
      if (after.length >= before.length) throw new Error(`non consommés : avant=${before.length} après=${after.length}`);
      return `${before.length} -> ${after.length} après consommation de ${r.consumed}`;
    });
  } finally {
    if (ticketId) {
      const res = await adminPurge(ticketId);
      console.log(`  purge ticket #${ticketId} : ${res}`);
      results.push([`purge du ticket #${ticketId}`, /purgé/.test(res) ? "OK" : "ECHEC", res]);
    }
    child.kill();
  }
  return { key, label: mode.label, results };
}

const arg = process.argv.find((a) => a.startsWith("--mode="));
const wanted = arg ? arg.split("=")[1] : "all";
const keys = wanted === "all" ? Object.keys(MODES) : [wanted];
const all = [];
for (const k of keys) all.push(await runMode(k));

console.log("\n================ RÉCAPITULATIF ================");
let failures = 0;
for (const m of all) {
  if (m.unsupported) { console.log(`NON SUP. ${m.label} — ${m.unsupported}`); continue; }
  const ko = m.results.filter((r) => r[1] === "ECHEC").length;
  failures += ko;
  console.log(`${ko === 0 ? "OK   " : "ECHEC"} ${m.label} — ${m.results.length - ko}/${m.results.length} étapes réussies`);
  for (const [name, , detail] of m.results.filter((r) => r[1] === "ECHEC")) console.log(`        ${name} : ${detail}`);
}
console.log(failures === 0 ? "\nTEST EXHAUSTIF : TOUT EST VERT" : `\nTEST EXHAUSTIF : ${failures} étape(s) en échec`);
process.exit(failures === 0 ? 0 : 1);
