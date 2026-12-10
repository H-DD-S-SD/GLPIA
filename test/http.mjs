// Test HTTP Stream + SSE + authentification Bearer/X-API-Key + clé utilisateur LibreChat.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const serverPath = join(__dirname, "..", "dist", "index.js");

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

// =========================================================================
// Partie 1 : Serveur protégé par MCP_AUTH_TOKEN (401 sans/mauvais jeton)
// =========================================================================
{
  const port = 18440 + Math.floor(Math.random() * 400);
  const token = "test-secret-token-glpia";
  const child = spawn(process.execPath, [serverPath, "--http", "--port", String(port), "--host", "127.0.0.1"], {
    env: {
      ...process.env,
      GLPI_URL: "http://127.0.0.1:9",
      GLPI_APP_TOKEN: "t",
      GLPI_EVENT_POLL_INTERVAL: "0",
      MCP_AUTH_TOKEN: token,
      LOG_LEVEL: "error",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    await waitReady(port);

    const unauth = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
    });
    assert.equal(unauth.status, 401, "Requête sans jeton doit renvoyer 401");

    const wrong = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Bearer wrong",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
    });
    assert.equal(wrong.status, 401, "Mauvais jeton doit renvoyer 401");

    const initRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "librechat-test", version: "1.0" } },
      }),
    });
    assert.equal(initRes.status, 200);
    const sessionId = initRes.headers.get("mcp-session-id");
    assert.ok(sessionId, "Mcp-Session-Id attendu");
    const initJson = parseSseData(await initRes.text());
    assert.equal(initJson.result.serverInfo.name, "glpia");

    await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Mcp-Session-Id": sessionId,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });

    const toolsRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Mcp-Session-Id": sessionId,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    assert.equal(toolsRes.status, 200);
    const toolsJson = parseSseData(await toolsRes.text());
    assert.equal(toolsJson.result.tools.length, 31, "31 outils attendus");

    const sseCtrl = new AbortController();
    const sseTimer = setTimeout(() => sseCtrl.abort(), 500);
    try {
      const sseRes = await fetch(`http://127.0.0.1:${port}/sse`, {
        headers: { "X-API-Key": token },
        signal: sseCtrl.signal,
      });
      assert.equal(sseRes.status, 200);
      assert.match(sseRes.headers.get("content-type") ?? "", /text\/event-stream/);
    } catch (e) {
      if (e.name !== "AbortError") throw e;
    } finally {
      clearTimeout(sseTimer);
    }
  } finally {
    child.kill("SIGTERM");
  }
}

// =========================================================================
// Partie 2 : Clé utilisateur GLPI transmise par LibreChat UI (sans .env user_token)
// =========================================================================
{
  const glpiServer = createServer((req, res) => {
    const path = decodeURIComponent(req.url ?? "");
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };

    if (req.method === "POST" && path.endsWith("/initSession")) {
      const auth = req.headers.authorization ?? "";
      const appTok = req.headers["app-token"] ?? "";
      if (appTok !== "app-secret") {
        return send(400, ["ERROR_APP_TOKEN_MISSING", "App-Token invalide ou manquant"]);
      }
      if (auth === "user_token tok-alice") return send(200, { session_token: "sess-alice" });
      if (auth === "user_token tok-bob") return send(200, { session_token: "sess-bob" });
      return send(401, ["ERROR_GLPI_LOGIN_USER_TOKEN", "Jeton utilisateur invalide"]);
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
    if (path.endsWith("/getGlpiConfig")) return send(200, { cfg_glpi: { version: "10.0.18", app_name: "GLPI Test" } });
    if (path.includes("/search/")) return send(200, { totalcount: 1 });
    if (/\/Ticket\/1(\?|$)/.test(path)) {
      return send(200, { id: 1, name: "Test isolation", status: 2, users_id_recipient: 10 });
    }
    if (path.includes("/User/10")) return send(200, { id: 10, name: "alice", firstname: "Alice", realname: "ALICE" });
    return send(404, {});
  });

  await new Promise((r) => glpiServer.listen(0, "127.0.0.1", r));
  const glpiPort = glpiServer.address().port;
  const port = 18840 + Math.floor(Math.random() * 400);

  const child = spawn(process.execPath, [serverPath, "--http", "--port", String(port), "--host", "127.0.0.1"], {
    env: {
      ...process.env,
      GLPI_URL: `http://127.0.0.1:${glpiPort}`,
      GLPI_VERSION: "10",
      GLPI_APP_TOKEN: "app-secret",
      GLPI_USER_TOKEN: "", // Volontairement vide : fourni par LibreChat UI !
      GLPI_READONLY: "false",
      MCP_AUTH_TOKEN: "",  // LibreChat envoie le user_token GLPI en Bearer
      GLPI_EVENT_POLL_INTERVAL: "0",
      LOG_LEVEL: "error",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  async function mcpCall(sessionId, headers, id, method, params = {}) {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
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

  async function callTool(sessionId, headers, id, name, args = {}) {
    const { body } = await mcpCall(sessionId, headers, id, "tools/call", { name, arguments: args });
    const text = body.result?.content?.find((c) => c.type === "text")?.text ?? "{}";
    return JSON.parse(text);
  }

  try {
    await waitReady(port);

    // 1) LibreChat découvre le serveur sans clé (initialize doit réussir)
    const init = await mcpCall(null, {}, 1, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "librechat-ui", version: "1.0" },
    });
    const sessionId = init.res.headers.get("mcp-session-id");
    assert.ok(sessionId);

    // 2) Appel sans clé -> session.active=false avec diagnostic explicite
    const noKeyInfo = await callTool(sessionId, {}, 2, "glpi_get_instance_info");
    assert.equal(noKeyInfo.instance.has_app_token, true);
    assert.equal(noKeyInfo.instance.has_user_token, false);
    assert.equal(noKeyInfo.session.active, false);
    assert.match(String(noKeyInfo.session.error), /GLPI_USER_TOKEN|LibreChat/);

    // 3) Sur la MÊME session, LibreChat transmet le user_token saisi (Authorization: Bearer)
    const aliceInfo = await callTool(sessionId, { Authorization: "Bearer tok-alice" }, 3, "glpi_get_instance_info");
    assert.equal(aliceInfo.session.active, true);
    assert.equal(aliceInfo.session.error, null);
    assert.equal(aliceInfo.session.login, "alice");
    assert.equal(aliceInfo.session.user_id, 10);
    assert.equal(aliceInfo.instance.glpi_version, "10.0.18");

    // 4) Alice prépare une action : elle est isolée dans le scope d'Alice
    const planAlice = await callTool(
      sessionId,
      { Authorization: "Bearer tok-alice" },
      4,
      "glpi_add_followup_plan",
      { ticket_id: 1, content: "Suivi Alice" },
    );
    assert.equal(planAlice.status, "pending_confirmation");

    // 5) Bob utilise X-GLPI-User-Token (ou une autre session Bearer) -> session Bob & file d'approbation vide
    const bobInfo = await callTool(sessionId, { "X-GLPI-User-Token": "tok-bob" }, 5, "glpi_get_instance_info");
    assert.equal(bobInfo.session.active, true);
    assert.equal(bobInfo.session.login, "bob");
    assert.equal(bobInfo.session.user_id, 20);

    const bobPending = await callTool(sessionId, { "X-GLPI-User-Token": "tok-bob" }, 6, "glpi_pending_actions");
    assert.equal(bobPending.count, 0, "les actions en attente d'Alice ne doivent pas fuiter vers Bob");

    // 6) Mauvaise clé GLPI -> erreur 401 remontée dans session.error
    const badInfo = await callTool(sessionId, { Authorization: "Bearer tok-invalid" }, 7, "glpi_get_instance_info");
    assert.equal(badInfo.session.active, false);
    assert.match(String(badInfo.session.error), /ERROR_GLPI_LOGIN_USER_TOKEN/);
  } finally {
    child.kill("SIGTERM");
    glpiServer.close();
  }
}

console.error("[http] HTTP Stream + SSE + Auth Bearer/X-API-Key + LibreChat user_token OK");
