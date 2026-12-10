// Test HTTP Stream + SSE + authentification Bearer/X-API-Key.
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const serverPath = join(__dirname, "..", "dist", "index.js");
const port = 18440 + Math.floor(Math.random() * 500);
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

async function waitReady() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Serveur HTTP non prêt");
}

function parseSseData(body) {
  const lines = body.split(/\r?\n/).filter((l) => l.startsWith("data:") && l.slice(5).trim());
  assert.ok(lines.length > 0, `Réponse SSE vide: ${body}`);
  return JSON.parse(lines[lines.length - 1].slice(5).trim());
}

try {
  await waitReady();

  // 1) Sans jeton -> 401
  const unauth = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
  });
  assert.equal(unauth.status, 401, "Requête sans jeton doit renvoyer 401");

  // 2) Mauvais jeton -> 401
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

  // 3) Bearer valide -> initialize + tools/list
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
  assert.equal(toolsJson.result.tools.length, 26, "26 outils attendus");

  // 4) SSE + X-API-Key accepté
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

  console.error("[http] HTTP Stream + SSE + Auth Bearer/X-API-Key OK (26 outils)");
} finally {
  child.kill("SIGTERM");
}
