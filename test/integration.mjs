// Test d'intégration multi-utilisateur : serveur MCP HTTP Stream réel (SANS GLPI_USER_TOKEN dans .env)
// + faux serveur GLPI HTTP.
// Vérifie :
//   1) Sans user_token -> MISSING_USER_TOKEN (401), 0 appel GLPI
//   2) Isolation Alice vs Bob (whoami, cache, file d'approbation)
//   3) Durcissement lecture seule frontend (X-GLPI-Readonly: true & ?readonly=true)
//   4) Flux d'écriture en 2 temps : plan -> pending_confirmation (0 write), confirm -> POST réel, cancel -> 0 write
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const serverPath = join(__dirname, "..", "dist", "index.js");
const log = (m) => process.stderr.write(`[itg] ${m}\n`);

async function waitReady(port) {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Serveur HTTP non prêt sur le port ${port}`);
}

function parseSseData(body) {
  const lines = body.split(/\r?\n/).filter((l) => l.startsWith("data:") && l.slice(5).trim());
  assert.ok(lines.length > 0, `Réponse SSE vide: ${body}`);
  return JSON.parse(lines[lines.length - 1].slice(5).trim());
}

// ===== FAUX GLPI =====
const hits = [];
const TICKET = {
  id: 123,
  name: "Impossible d'imprimer",
  status: 3,
  priority: 3,
  urgency: 3,
  impact: 3,
  type: 1,
  users_id_assign: null,
  users_id_recipient: 1,
  date_mod: "2026-09-28T10:00:00",
};
const SEARCHOPTS = {
  2: { id: 2, field: "id" },
  5: { id: 5, field: "name", name: "Titre" },
  12: { id: 12, field: "status", name: "Statut" },
  10: { id: 10, field: "priority", name: "Priorité" },
  4: { id: 4, field: "date_mod" },
  7: { id: 7, field: "itilcategories_id" },
  14: { id: 14, field: "type" },
};

const glpi = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const path = decodeURIComponent(req.url ?? "");
    hits.push({ method: req.method, path, body: body || undefined });
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };

    if (req.method === "POST" && path.endsWith("/initSession")) {
      const auth = req.headers.authorization ?? "";
      if (auth === "user_token tok-alice") return send(200, { session_token: "sess-alice" });
      if (auth === "user_token tok-bob") return send(200, { session_token: "sess-bob" });
      return send(401, ["ERROR_GLPI_LOGIN_USER_TOKEN", "Jeton invalide"]);
    }

    const sessTok = req.headers["session-token"] ?? "";
    const login = sessTok === "sess-alice" ? "alice" : sessTok === "sess-bob" ? "bob" : null;
    if (!login) return send(401, ["ERROR_SESSION_TOKEN_INVALID", "Session invalide"]);

    if (path.endsWith("/getMyProfiles")) return send(200, { myprofiles: [{ id: 4, name: "Super-Admin" }] });
    if (path.endsWith("/changeActiveProfile") || path.endsWith("/changeActiveEntities")) return send(200, {});
    if (path.endsWith("/getFullSession")) {
      return send(200, {
        session: {
          glpiID: login === "alice" ? 10 : 20,
          glpiname: login,
          glpirealname: login.toUpperCase(),
          glpifirstname: login,
          glpiactiveprofile: { id: 4, name: "Super-Admin", interface: "central" },
          glpiactiveentities: [0],
        },
      });
    }
    if (path.endsWith("/getMyEntities")) return send(200, { myentities: [{ id: 0, name: "Root" }] });
    if (req.method === "GET" && path.startsWith("/apirest.php/User/1")) {
      return send(200, { id: 1, name: "rdupont", firstname: "Robin", realname: "DUPONT" });
    }
    if (req.method === "GET" && path.startsWith("/apirest.php/Ticket/123/")) return send(200, []);
    if (req.method === "GET" && path.startsWith("/apirest.php/listSearchOptions/")) return send(200, SEARCHOPTS);
    if (req.method === "GET" && /\/apirest\.php\/Ticket\/123(\?|$)/.test(path)) return send(200, TICKET);
    if (req.method === "POST" && path.endsWith("/ITILFollowup")) return send(201, [{ id: 999 }]);
    send(404, { error: { message: "not found: " + path } });
  });
});

await new Promise((r) => glpi.listen(0, "127.0.0.1", r));
const glpiPort = glpi.address().port;
const mcpPort = 19100 + Math.floor(Math.random() * 400);
log(`Faux GLPI sur 127.0.0.1:${glpiPort} | GLPIA HTTP sur 127.0.0.1:${mcpPort}`);

// ===== LANCE GLPIA (SANS GLPI_USER_TOKEN dans l'environnement !) =====
const child = spawn(process.execPath, [serverPath, "--http", "--host", "127.0.0.1", "--port", String(mcpPort)], {
  env: {
    ...process.env,
    GLPI_URL: `http://127.0.0.1:${glpiPort}`,
    GLPI_VERSION: "10",
    GLPI_APP_TOKEN: "app",
    GLPI_READONLY: "false",
    MCP_AUTH_TOKEN: "",
    GLPI_EVENT_POLL_INTERVAL: "0",
    LOG_LEVEL: "error",
  },
  stdio: ["ignore", "pipe", "pipe"],
});

async function mcpCall(endpoint, sessionId, headers, id, method, params = {}) {
  const res = await fetch(`http://127.0.0.1:${mcpPort}${endpoint}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  assert.equal(res.status, 200, `${method} HTTP status=${res.status}`);
  const body = parseSseData(await res.text());
  return { res, body };
}

async function callTool(endpoint, sessionId, headers, id, name, args = {}) {
  const { body } = await mcpCall(endpoint, sessionId, headers, id, "tools/call", { name, arguments: args });
  const text = body.result?.content?.find((c) => c.type === "text")?.text ?? "{}";
  return JSON.parse(text);
}

const hardTimeout = setTimeout(() => {
  log("TIMEOUT GLOBAL");
  child.kill();
  glpi.close();
  process.exit(2);
}, 20000);

try {
  await waitReady(mcpPort);

  // --- 0) Initialisation sans user_token + vérification MISSING_USER_TOKEN ---
  const initAnon = await mcpCall("/mcp", null, {}, 1, "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "itg-anon", version: "1.0" },
  });
  const sidAnon = initAnon.res.headers.get("mcp-session-id");
  assert.ok(sidAnon);

  const noTok = await callTool("/mcp", sidAnon, {}, 2, "glpi_get_ticket", { ticket_id: 123 });
  assert.equal(noTok.error, "MISSING_USER_TOKEN");
  assert.equal(noTok.status, 401);
  assert.equal(hits.length, 0, "aucun appel HTTP vers GLPI sans user_token");

  // --- 1) Session Alice : normalisation + cache + whoami ---
  const initAlice = await mcpCall("/mcp", null, { Authorization: "Bearer tok-alice" }, 10, "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "itg-alice", version: "1.0" },
  });
  const sidAlice = initAlice.res.headers.get("mcp-session-id");
  const aliceHeaders = { Authorization: "Bearer tok-alice" };

  const whoAlice = await callTool("/mcp", sidAlice, aliceHeaders, 11, "glpi_whoami");
  assert.equal(whoAlice.login, "alice");
  assert.equal(whoAlice.user_id, 10);

  const t1 = await callTool("/mcp", sidAlice, aliceHeaders, 12, "glpi_get_ticket", { ticket_id: 123 });
  assert.equal(t1.recipient?.id, 1);
  assert.equal(t1.recipient?.name, "rdupont (Robin DUPONT)");
  assert.equal(t1.status?.id, 3);
  assert.equal(t1.status?.label, "En cours");

  await callTool("/mcp", sidAlice, aliceHeaders, 13, "glpi_get_ticket", { ticket_id: 123 });
  const ticketGets = hits.filter((h) => /\/apirest\.php\/Ticket\/123(\?|$)/.test(h.path)).length;
  assert.equal(ticketGets, 1, `cache de lecture attendu à 1, reçu ${ticketGets}`);

  // --- 2) Durcissement lecture seule côté frontend (en-tête & query param) ---
  const roPlanHeader = await callTool(
    "/mcp",
    sidAlice,
    { ...aliceHeaders, "X-GLPI-Readonly": "true" },
    14,
    "glpi_add_followup_plan",
    { ticket_id: 123, content: "Refusé par X-GLPI-Readonly" },
  );
  assert.equal(roPlanHeader.error, "READ_ONLY");
  assert.equal(roPlanHeader.status, 403);

  const initQueryRo = await mcpCall("/mcp?readonly=true", null, aliceHeaders, 15, "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "itg-ro-query", version: "1.0" },
  });
  const sidQueryRo = initQueryRo.res.headers.get("mcp-session-id");
  const roPlanQuery = await callTool("/mcp?readonly=true", sidQueryRo, aliceHeaders, 16, "glpi_add_followup_plan", {
    ticket_id: 123,
    content: "Refusé par ?readonly=true",
  });
  assert.equal(roPlanQuery.error, "READ_ONLY");
  assert.equal(roPlanQuery.status, 403);

  // --- 3) Plan d'écriture Alice -> 0 écriture GLPI + isolation vis-à-vis de Bob ---
  const plan = await callTool("/mcp", sidAlice, aliceHeaders, 20, "glpi_add_followup_plan", {
    ticket_id: 123,
    content: "Bonjour, nous avons effectué les vérifications.",
  });
  assert.equal(plan.status, "pending_confirmation");
  assert.ok(plan.pending_id);

  const postWritesBefore = hits.filter(
    (h) =>
      h.method === "POST" &&
      !h.path.endsWith("/initSession") &&
      !h.path.endsWith("/changeActiveProfile") &&
      !h.path.endsWith("/changeActiveEntities"),
  );
  assert.equal(postWritesBefore.length, 0, "le plan ne doit déclencher aucune écriture GLPI");

  // Bob a son propre whoami et une file d'approbation vide
  const bobHeaders = { "X-GLPI-User-Token": "tok-bob" };
  const whoBob = await callTool("/mcp", sidAnon, bobHeaders, 21, "glpi_whoami");
  assert.equal(whoBob.login, "bob");
  assert.equal(whoBob.user_id, 20);
  const bobPending = await callTool("/mcp", sidAnon, bobHeaders, 22, "glpi_pending_actions");
  assert.equal(bobPending.count, 0, "les plans d'Alice ne doivent pas fuiter vers Bob");

  // --- 4) Confirmation Alice -> mutation réelle ---
  const conf = await callTool("/mcp", sidAlice, aliceHeaders, 23, "glpi_confirm_action", {
    pending_id: plan.pending_id,
  });
  assert.equal(conf.executed, true);
  const fupPost = hits.find((h) => h.method === "POST" && h.path.endsWith("/ITILFollowup"));
  assert.ok(fupPost, "une écriture POST /ITILFollowup est attendue après confirmation");
  const sentBody = JSON.parse(fupPost.body || "{}");
  assert.ok(Array.isArray(sentBody.input));
  assert.ok(String(sentBody.input[0].content).includes("vérifications"));
  assert.equal(sentBody.input[0].is_private, false);
  assert.equal(Number(sentBody.input[0].items_id), 123);
  assert.equal(sentBody.input[0].itemtype, "Ticket");

  // --- 5) Plan + cancel -> aucune écriture supplémentaire ---
  const plan2 = await callTool("/mcp", sidAlice, aliceHeaders, 24, "glpi_add_followup_plan", {
    ticket_id: 123,
    content: "À annuler",
  });
  const cancel = await callTool("/mcp", sidAlice, aliceHeaders, 25, "glpi_cancel_action", {
    pending_id: plan2.pending_id,
  });
  assert.equal(cancel.cancelled, true);
  const fupPosts = hits.filter((h) => h.method === "POST" && h.path.endsWith("/ITILFollowup")).length;
  assert.equal(fupPosts, 1);

  log("INTEGRATION OK : multi-utilisateur sans .env user_token + readonly frontend + confirmation 2 temps");
  clearTimeout(hardTimeout);
  child.kill("SIGTERM");
  glpi.close();
  process.exit(0);
} catch (e) {
  log("INTEGRATION FAILED: " + (e instanceof Error ? e.stack || e.message : String(e)));
  clearTimeout(hardTimeout);
  child.kill("SIGTERM");
  glpi.close();
  process.exit(1);
}
