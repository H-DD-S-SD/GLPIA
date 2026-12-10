// Test LIVE de GLPIA contre l'instance GLPI de test du homelab (PVE, CT106).
//
// Exerce les ÉCRITURES réelles via le serveur MCP (flux de confirmation en 2 temps) :
// création de ticket, suivi public, note privée, affectation, relecture, puis purge.
// Ne touche JAMAIS la prod : l'URL vient du fichier d'accès de test.
//
// Fichier d'accès (déposé par l'agent homelab, hors dépôt git) :
//   C:/Users/robin.savouret/AppData/Local/hermes/glpi-test-acces.txt
//   surcharge possible : GLPIA_TEST_ACCESS_FILE=<chemin>
//
// Usage : node test/live-homelab.mjs [--mode=v1|v11|v2|all]
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const ACCESS_FILE =
  process.env.GLPIA_TEST_ACCESS_FILE ?? "C:/Users/robin.savouret/AppData/Local/hermes/glpi-test-acces.txt";

// ---------- lecture du fichier d'accès (secrets jamais affichés) ----------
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

const MODES = {
  v1: {
    label: "v1 legacy /apirest.php (GLPI_VERSION=10)",
    env: { GLPI_URL: ACCESS.base, GLPI_VERSION: "10", GLPI_APP_TOKEN: ACCESS.appToken, GLPI_USER_TOKEN: ACCESS.userToken },
  },
  v11: {
    label: "v1 /api.php/v1 (GLPI_VERSION=11)",
    env: { GLPI_URL: ACCESS.base, GLPI_VERSION: "11", GLPI_APP_TOKEN: ACCESS.appToken, GLPI_USER_TOKEN: ACCESS.userToken },
  },
  v2: {
    label: "v2 OAuth2 /api.php/v2 (GLPI_API_V2=1)",
    env: {
      GLPI_URL: ACCESS.base,
      GLPI_VERSION: "11",
      GLPI_API_V2: "1",
      GLPI_OAUTH_CLIENT_ID: ACCESS.clientId,
      GLPI_OAUTH_CLIENT_SECRET: ACCESS.clientSecret,
      GLPI_OAUTH_TOKEN_URL: `${ACCESS.base}/api.php/v2.3/token`,
    },
  },
};

// ---------- pilote MCP ----------
function startServer(extraEnv) {
  const env = { ...process.env, ...extraEnv, GLPI_READONLY: "false", GLPI_EVENT_POLL_INTERVAL: "0", LOG_LEVEL: "error" };
  const child = spawn(process.execPath, [join(root, "dist", "index.js")], { env, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  let seq = 0;
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += d.toString();
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        continue;
      }
      if (m.id !== undefined && pending.has(m.id)) {
        const { resolve, reject } = pending.get(m.id);
        pending.delete(m.id);
        m.error ? reject(new Error(JSON.stringify(m.error).slice(0, 300))) : resolve(m.result);
      }
    }
  });
  let errText = "";
  child.stderr.on("data", (d) => {
    errText += d.toString();
    if (/error|ERREUR|failed/i.test(d.toString())) process.stderr.write("[srv] " + d.toString().slice(0, 300));
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`délai dépassé (${method}). stderr : ${errText.replace(/\s+/g, " ").slice(0, 240)}`));
      }, 30000);
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const call = async (name, args = {}) => {
    const r = await send("tools/call", { name, arguments: args });
    const t = r.content?.find((c) => c.type === "text")?.text ?? "";
    try {
      return JSON.parse(t);
    } catch {
      // FastMCP renvoie l'échec d'un outil en texte : le remonter tel quel,
      // c'est le message d'erreur GLPI qui intéresse le test.
      throw new Error(t.replace(/\s+/g, " ").slice(0, 280));
    }
  };
  return { child, send, call, stderrText: () => errText };
}

// ---------- purge du ticket de test (compte Super-Admin : le profil 6 ne peut pas supprimer) ----------
async function adminPurge(ticketId) {
  const h = { "App-Token": ACCESS.appToken, "Content-Type": "application/json" };
  const init = await fetch(`${ACCESS.base}/apirest.php/initSession`, {
    method: "POST",
    headers: h,
    body: JSON.stringify({ login: ACCESS.adminLogin, password: ACCESS.adminPassword }),
  });
  if (!init.ok) return `initSession admin HTTP ${init.status}`;
  const { session_token } = await init.json();
  const hp = { "App-Token": ACCESS.appToken, "Session-Token": session_token };
  const del = await fetch(`${ACCESS.base}/apirest.php/Ticket/${ticketId}?force_purge=1`, { method: "DELETE", headers: hp });
  const body = (await del.text()).slice(0, 160);
  return del.ok ? `purgé (HTTP ${del.status})` : `HTTP ${del.status} ${body}`;
}

// ---------- scénario ----------
const STAMP = `[TEST GLPIA ${new Date().toISOString().replace(/[:.]/g, "-")}]`;

async function runMode(key) {
  const mode = MODES[key];
  console.log(`\n================ ${mode.label} ================`);
  const { child, send, call, stderrText } = startServer(mode.env);
  const results = [];
  const step = async (name, fn) => {
    try {
      const detail = await fn();
      results.push([name, "OK", detail ?? ""]);
      console.log(`  OK    ${name}${detail ? " — " + detail : ""}`);
    } catch (e) {
      results.push([name, "ECHEC", e.message.slice(0, 200)]);
      console.log(`  ECHEC ${name} — ${e.message.slice(0, 200)}`);
    }
  };
  let ticketId = null;

  try {
    try {
      await send("initialize", { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "live-homelab", version: "1" } });
    } catch (e) {
      // Mode volontairement refusé par la config (API HL non supportée) : ce
      // n'est pas un échec de test, c'est le comportement attendu.
      if (/GLPI_API_V2|api HL/i.test(e.message + stderrText())) {
        child.kill();
        return { key, label: mode.label, results, unsupported: "l'API HL (v2/v2.3) n'est pas supportée : refus explicite au démarrage" };
      }
      throw e;
    }
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    await step("lecture : glpi_search_tickets", async () => {
      const res = await call("glpi_search_tickets", { limit: 3 });
      return `${res.tickets?.length ?? 0} ticket(s) lus`;
    });

    await step("écriture : création de ticket (plan + confirm)", async () => {
      const plan = await call("glpi_create_ticket_plan", {
        name: `${STAMP} ticket de test GLPIA`,
        content: "Ticket créé automatiquement par le test live GLPIA. Il sera purgé à la fin du test.",
        type: "incident",
        urgency: 3,
      });
      if (plan.status !== "pending_confirmation" || !plan.pending_id) throw new Error(`plan inattendu : ${JSON.stringify(plan).slice(0, 160)}`);
      const done = await call("glpi_confirm_action", { pending_id: plan.pending_id });
      const id = Array.isArray(done.glpi_result) ? done.glpi_result[0]?.id : done.glpi_result?.id;
      if (!id) throw new Error(`pas d'id de ticket : ${JSON.stringify(done).slice(0, 160)}`);
      ticketId = Number(id);
      return `ticket #${ticketId}`;
    });

    await step("écriture : suivi public (plan + confirm)", async () => {
      if (!ticketId) throw new Error("pas de ticket de test");
      const plan = await call("glpi_add_followup_plan", {
        ticket_id: ticketId,
        content: `${STAMP} suivi PUBLIC de test : visible du demandeur.`,
        is_private: false,
      });
      if (!plan.pending_id) throw new Error("pas de pending_id");
      const done = await call("glpi_confirm_action", { pending_id: plan.pending_id });
      const id = Array.isArray(done.glpi_result) ? done.glpi_result[0]?.id : done.glpi_result?.id;
      return `suivi #${id ?? "?"}`;
    });

    await step("écriture : NOTE PRIVÉE (plan + confirm)", async () => {
      if (!ticketId) throw new Error("pas de ticket de test");
      const plan = await call("glpi_add_followup_plan", {
        ticket_id: ticketId,
        content: `${STAMP} note privee de test : ne doit pas etre visible du demandeur.`,
        is_private: true,
      });
      if (!/note priv/i.test(plan.detail ?? "")) throw new Error(`le résumé ne signale pas la note privée : ${(plan.detail ?? "").slice(0, 120)}`);
      const done = await call("glpi_confirm_action", { pending_id: plan.pending_id });
      const id = Array.isArray(done.glpi_result) ? done.glpi_result[0]?.id : done.glpi_result?.id;
      return `note privée #${id ?? "?"}`;
    });

    await step("écriture : affectation technicien (plan + confirm)", async () => {
      if (!ticketId) throw new Error("pas de ticket de test");
      const plan = await call("glpi_assign_ticket_plan", { ticket_id: ticketId, users_id: [2], role: "assignee" });
      if (!plan.pending_id) throw new Error("pas de pending_id");
      await call("glpi_confirm_action", { pending_id: plan.pending_id });
      return "assignation envoyée";
    });

    await step("relecture : timeline (note privée étiquetée, suivi public présent)", async () => {
      if (!ticketId) throw new Error("pas de ticket de test");
      const res = await call("glpi_get_ticket_timeline", { ticket_id: ticketId });
      const tl = res.timeline ?? [];
      const fups = tl.filter((x) => x.kind === "followup");
      const priv = fups.filter((x) => Boolean(x.is_private));
      const pub = fups.filter((x) => !x.is_private);
      if (pub.length < 1) throw new Error("le suivi public est absent de la timeline");
      if (priv.length < 1) throw new Error("la note privée est absente de la timeline");
      return `${fups.length} suivi(s), dont ${priv.length} privé(s)`;
    });

    await step("relecture : la note privée est bien marquée privée côté GLPI", async () => {
      if (!ticketId) throw new Error("pas de ticket de test");
      const res = await call("glpi_get_ticket_followups", { ticket_id: ticketId });
      const rows = res.followups ?? [];
      const priv = rows.filter((r) => Boolean(r.is_private));
      if (priv.length !== 1) throw new Error(`attendu 1 suivi privé, trouvé ${priv.length}`);
      if (!String(priv[0].content).includes("note privee de test")) throw new Error("contenu de la note privée inattendu");
      return "is_private=true confirmé";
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

// ---------- exécution ----------
const arg = process.argv.find((a) => a.startsWith("--mode="));
const wanted = arg ? arg.split("=")[1] : "all";
const keys = wanted === "all" ? Object.keys(MODES) : [wanted];
const all = [];
for (const k of keys) all.push(await runMode(k));

console.log("\n================ RÉCAPITULATIF ================");
let failures = 0;
for (const m of all) {
  if (m.unsupported) {
    console.log(`NON SUP. ${m.label} — ${m.unsupported}`);
    continue;
  }
  const ko = m.results.filter((r) => r[1] === "ECHEC").length;
  failures += ko;
  console.log(`${ko === 0 ? "OK   " : "ECHEC"} ${m.label} — ${m.results.length - ko}/${m.results.length} étapes réussies`);
  for (const [name, state, detail] of m.results.filter((r) => r[1] === "ECHEC")) {
    console.log(`        ${name} : ${detail}`);
  }
}
console.log(failures === 0 ? "\nTEST LIVE : TOUT EST VERT" : `\nTEST LIVE : ${failures} étape(s) en échec`);
process.exit(failures === 0 ? 0 : 1);
