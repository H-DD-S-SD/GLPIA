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

test("loadConfig applique les défauts sécurisés (GLPI_READONLY=true, MCP_HTTP_HOST=127.0.0.1)", () => {
  const cfg = loadConfig({ GLPI_URL: "https://glpi.exemple.fr" });
  assert.equal(cfg.writes.readOnly, true);
  assert.equal(cfg.mcp.httpHost, "127.0.0.1");
  assert.equal(cfg.mcp.transport, "stdio");
  assert.equal(cfg.glpi.version, "10");
  assert.equal(cfg.glpi.apiPrefix, "/apirest.php");
  assert.equal(cfg.service.stripHtml, true);
  assert.equal(cfg.service.defaultLimit, 25);
  assert.equal(cfg.service.maxLimit, 200);
  assert.equal(cfg.glpi.activeEntityId, 0);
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

test("publicConfigView n'expose aucun secret", () => {
  const cfg = loadConfig({
    GLPI_URL: "https://glpi.exemple.fr",
    GLPI_APP_TOKEN: "secret-app-token",
    GLPI_USER_TOKEN: "secret-user-token",
    MCP_AUTH_TOKEN: "secret-mcp-token",
  });
  const viewStr = JSON.stringify(publicConfigView(cfg));
  assert.equal(viewStr.includes("secret-app-token"), false);
  assert.equal(viewStr.includes("secret-user-token"), false);
  assert.equal(viewStr.includes("secret-mcp-token"), false);
  const view = publicConfigView(cfg);
  assert.equal((view["glpi"] as Record<string, unknown>)["has_app_token"], true);
  assert.equal((view["mcp"] as Record<string, unknown>)["auth_enabled"], true);
});

test("registerTools respecte MCP_ENABLED_TOOL_GROUPS, MCP_DISABLED_TOOLS et GLPI_HIDE_WRITE_TOOLS_IN_READONLY", () => {
  const makeServer = (env: Record<string, string>) => {
    const cfg = loadConfig({ GLPI_URL: "https://glpi.exemple.fr", ...env });
    const client = new GlpiClient(toGlpiClientConfig(cfg));
    const service = new GlpiService(client, toGlpiServiceOptions(cfg));
    const store = new EventStore(":memory:");
    const approval = new ApprovalStore(60);
    const server = new FastMCP<McpAuthSession>({ name: "test", version: "0.2.0" });
    const tools = registerTools(server, { config: cfg, service, approval, store });
    store.close();
    return tools;
  };

  const all = makeServer({});
  assert.equal(all.length, 31, "31 outils complets attendus par défaut");

  const readOnlyHidden = makeServer({
    GLPI_READONLY: "true",
    GLPI_HIDE_WRITE_TOOLS_IN_READONLY: "true",
  });
  assert.equal(readOnlyHidden.length, 22, "20 lecture + 2 événements (sans write ni approval)");
  assert.equal(readOnlyHidden.includes("glpi_confirm_action"), false);
  assert.equal(readOnlyHidden.includes("glpi_create_ticket_plan"), false);

  const filtered = makeServer({
    MCP_ENABLED_TOOL_GROUPS: "read",
    MCP_DISABLED_TOOLS: "glpi_get_user_consumables,glpi_get_asset_info",
  });
  assert.equal(filtered.length, 18);
  assert.equal(filtered.includes("glpi_get_user_consumables"), false);
  assert.equal(filtered.includes("glpi_get_asset_info"), false);
});
