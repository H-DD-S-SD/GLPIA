import { test } from "node:test";
import assert from "node:assert/strict";
import { FastMCP } from "fastmcp";
import { GlpiClient, GlpiService } from "@pablo/glpi-api";
import {
  loadConfig,
  publicConfigView,
  toGlpiClientConfig,
  toGlpiServiceOptions,
} from "../src/config.js";
import { applyCliArgs } from "../src/index.js";
import { EventStore } from "../src/events/store.js";
import { ApprovalStore } from "../src/mcp/approval.js";
import { registerTools } from "../src/mcp/tools.js";
import type { McpAuthSession } from "../src/mcp/scopes.js";

test("loadConfig applique les défauts multi-utilisateur sécurisés (GLPI_READONLY=true, httpStream, 127.0.0.1)", () => {
  const cfg = loadConfig({ GLPI_URL: "https://glpi.exemple.fr" });
  assert.equal(cfg.writes.readOnly, true);
  assert.equal(cfg.mcp.httpHost, "127.0.0.1");
  assert.equal(cfg.mcp.transport, "httpStream");
  assert.equal(cfg.mcp.scopeIdleTtlSec, 1800);
  assert.equal(cfg.glpi.authMode, "per-user-header");
  assert.equal(cfg.glpi.configured, false);
  assert.equal(cfg.glpi.version, "10");
  assert.equal(cfg.glpi.apiPrefix, "/apirest.php");
  assert.equal(cfg.service.stripHtml, true);
  assert.equal(cfg.service.defaultLimit, 25);
  assert.equal(cfg.service.maxLimit, 200);
  assert.equal(cfg.glpi.activeEntityId, 0);

  const cfgReady = loadConfig({ GLPI_URL: "https://glpi.exemple.fr", GLPI_APP_TOKEN: "app-only" });
  assert.equal(cfgReady.glpi.configured, true);
});

test("applyCliArgs surcharge les variables d'environnement et supporte --print-config", () => {
  const { env, printConfig } = applyCliArgs(
    [
      "--http",
      "--host",
      "0.0.0.0",
      "--port",
      "9000",
      "--readwrite",
      "--glpi-url",
      "https://glpi11.exemple.fr",
      "--glpi-version",
      "11",
      "--tool-groups",
      "read,events",
      "--disable-tools",
      "glpi_get_user_consumables",
      "--print-config",
    ],
    {},
  );
  assert.equal(printConfig, true);
  const cfg = loadConfig(env);
  assert.equal(cfg.mcp.transport, "httpStream");
  assert.equal(cfg.mcp.httpHost, "0.0.0.0");
  assert.equal(cfg.mcp.httpPort, 9000);
  assert.equal(cfg.writes.readOnly, false);
  assert.equal(cfg.glpi.version, "11");
  assert.equal(cfg.glpi.apiPrefix, "/api.php/v1");
  assert.deepEqual(cfg.mcp.enabledToolGroups, ["read", "events"]);
  assert.deepEqual(cfg.mcp.disabledTools, ["glpi_get_user_consumables"]);
});

test("publicConfigView n'expose aucun secret et ne référence aucun user_token d'environnement", () => {
  const cfg = loadConfig({
    GLPI_URL: "https://glpi.exemple.fr",
    GLPI_APP_TOKEN: "secret-app-token",
    MCP_AUTH_TOKEN: "secret-mcp-token",
  });
  const view = publicConfigView(cfg);
  const viewStr = JSON.stringify(view);
  assert.equal(viewStr.includes("secret-app-token"), false);
  assert.equal(viewStr.includes("secret-mcp-token"), false);
  assert.equal(viewStr.includes("has_user_token"), false);
  const glpi = view["glpi"] as Record<string, unknown>;
  const writes = view["writes"] as Record<string, unknown>;
  const mcp = view["mcp"] as Record<string, unknown>;
  assert.equal(glpi["auth_mode"], "per-user-header");
  assert.equal(glpi["has_app_token"], true);
  assert.equal(glpi["configured"], true);
  assert.equal(writes["frontend_readonly_override_supported"], true);
  assert.equal(mcp["auth_enabled"], true);
  assert.equal(mcp["scope_idle_ttl_sec"], 1800);
});

test("registerTools expose les 57 outils et respecte groupes, désactivations et GLPI_HIDE_WRITE_TOOLS_IN_READONLY", () => {
  const makeServer = (env: Record<string, string>) => {
    const cfg = loadConfig({ GLPI_URL: "https://glpi.exemple.fr", ...env });
    const client = new GlpiClient(toGlpiClientConfig(cfg));
    const service = new GlpiService(client, toGlpiServiceOptions(cfg));
    const store = new EventStore(":memory:");
    const approval = new ApprovalStore(60);
    const server = new FastMCP<McpAuthSession>({ name: "test", version: "0.3.0" });
    const tools = registerTools(server, { config: cfg, service, approval, store });
    store.close();
    return tools;
  };

  const all = makeServer({});
  assert.equal(all.length, 57, "57 outils complets attendus par défaut (35 read + 2 events + 3 approval + 17 write)");
  assert.equal(all.includes("glpi_whoami"), true);
  assert.equal(all.includes("glpi_search_knowbase"), true);
  assert.equal(all.includes("glpi_search_problems"), true);
  assert.equal(all.includes("glpi_search_changes"), true);
  assert.equal(all.includes("glpi_get_computer_software"), true);
  assert.equal(all.includes("glpi_upload_ticket_document_plan"), true);
  assert.equal(all.includes("glpi_delete_ticket_plan"), true);

  const readOnlyHidden = makeServer({
    GLPI_READONLY: "true",
    GLPI_HIDE_WRITE_TOOLS_IN_READONLY: "true",
  });
  assert.equal(readOnlyHidden.length, 37, "35 lecture + 2 événements (sans write ni approval)");
  assert.equal(readOnlyHidden.includes("glpi_confirm_action"), false);
  assert.equal(readOnlyHidden.includes("glpi_create_ticket_plan"), false);
  assert.equal(readOnlyHidden.includes("glpi_delete_ticket_plan"), false);

  const filtered = makeServer({
    MCP_ENABLED_TOOL_GROUPS: "read",
    MCP_DISABLED_TOOLS: "glpi_get_user_consumables,glpi_get_asset_info",
  });
  assert.equal(filtered.length, 33);
  assert.equal(filtered.includes("glpi_get_user_consumables"), false);
  assert.equal(filtered.includes("glpi_get_asset_info"), false);
});
