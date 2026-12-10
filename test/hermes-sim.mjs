// Test manuel multi-utilisateur HTTP contre une instance GLPI réelle.
// Le serveur ne reçoit JAMAIS de user_token dans son environnement : la clé
// personnelle (variable GLPI_CLIENT_USER_TOKEN côté client) est envoyée en en-tête Bearer.
import { spawn } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import "dotenv/config";

const __dirname = dirname(fileURLToPath(import.meta.url));
const glpiUrl = process.env.GLPI_URL;
const appToken = process.env.GLPI_APP_TOKEN;
const clientUserToken = process.env.GLPI_CLIENT_USER_TOKEN;
const assetQuery = process.env.GLPI_TEST_ASSET_QUERY || process.argv[2] || "";

if (!glpiUrl || !appToken || !clientUserToken) {
  console.error(
    "Définissez GLPI_URL, GLPI_APP_TOKEN (serveur) et GLPI_CLIENT_USER_TOKEN (en-tête client).",
  );
  process.exit(2);
}

const port = 19500 + Math.floor(Math.random() * 400);
const child = spawn(process.execPath, [join(__dirname, "..", "dist", "index.js"), "--http", "--port", String(port)], {
  env: {
    ...process.env,
    GLPI_URL: glpiUrl,
    GLPI_APP_TOKEN: appToken,
    MCP_AUTH_TOKEN: "",
    GLPI_EVENT_POLL_INTERVAL: "0",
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
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Serveur HTTP non prêt");
}

function parseSse(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.startsWith("data:") && l.slice(5).trim());
  return JSON.parse(lines[lines.length - 1].slice(5).trim());
}

let reqId = 0;
let sessionId = null;

async function mcp(method, params = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${clientUserToken}`,
      ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++reqId, method, params }),
  });
  sessionId = res.headers.get("mcp-session-id") || sessionId;
  return parseSse(await res.text()).result;
}

async function call(name, args = {}) {
  const r = await mcp("tools/call", { name, arguments: args });
  const t = r?.content?.find((c) => c.type === "text")?.text ?? "{}";
  return JSON.parse(t);
}

try {
  await waitReady();
  await mcp("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "hermes-sim", version: "3.0" },
  });

  console.log("== TEST 1 : glpi_whoami ==");
  console.log(JSON.stringify(await call("glpi_whoami"), null, 2).slice(0, 800));

  console.log("\n== TEST 2 : glpi_search_tickets (5 derniers) ==");
  console.log(JSON.stringify(await call("glpi_search_tickets", { limit: 5 }), null, 2).slice(0, 900));

  if (assetQuery) {
    console.log(`\n== TEST 3 : glpi_get_asset_info('${assetQuery}') ==`);
    console.log(JSON.stringify(await call("glpi_get_asset_info", { query: assetQuery }), null, 2).slice(0, 1200));
  }

  console.log("\n== TEST 4 : écriture SANS confirmation intermédiaire impossible ==");
  console.log(
    JSON.stringify(
      await call("glpi_confirm_action", { pending_id: "00000000-0000-4000-8000-000000000000" }),
    ).slice(0, 240),
  );
} finally {
  child.kill("SIGTERM");
}
console.log("\nTESTS HERMES-SIM TERMINÉS");
