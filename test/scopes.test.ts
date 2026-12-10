import { test } from "node:test";
import assert from "node:assert/strict";
import type http from "node:http";
import { loadConfig } from "../src/config.js";
import { GlpiClient } from "../src/glpi/client.js";
import { GlpiNotConfiguredError } from "../src/glpi/errors.js";
import { GlpiService } from "../src/service/service.js";
import { ApprovalStore } from "../src/mcp/approval.js";
import {
  ScopeManager,
  createHttpAuthenticator,
  extractGlpiUserToken,
} from "../src/mcp/scopes.js";

function fakeReq(headers: Record<string, string | string[] | undefined>): http.IncomingMessage {
  return { headers } as unknown as http.IncomingMessage;
}

test("extractGlpiUserToken : lit Bearer, user_token, X-API-Key, X-GLPI-User-Token et User-Token", () => {
  assert.equal(
    extractGlpiUserToken(fakeReq({ authorization: "Bearer tok-123" }), { allowBearerAndApiKey: true }),
    "tok-123",
  );
  assert.equal(
    extractGlpiUserToken(fakeReq({ authorization: "user_token tok-456" }), { allowBearerAndApiKey: true }),
    "tok-456",
  );
  assert.equal(
    extractGlpiUserToken(fakeReq({ "x-api-key": "tok-key" }), { allowBearerAndApiKey: true }),
    "tok-key",
  );
  assert.equal(
    extractGlpiUserToken(
      fakeReq({ authorization: "Bearer mcp-secret", "x-glpi-user-token": "glpi-user-tok" }),
      { allowBearerAndApiKey: false },
    ),
    "glpi-user-tok",
  );
  assert.equal(
    extractGlpiUserToken(fakeReq({ authorization: "Bearer mcp-secret" }), { allowBearerAndApiKey: false }),
    "",
  );
  assert.equal(
    extractGlpiUserToken(fakeReq({ authorization: "Bearer undefined" }), { allowBearerAndApiKey: true }),
    "",
  );
});

test("createHttpAuthenticator : sans MCP_AUTH_TOKEN accepte initialize vide et propage la clé utilisateur", async () => {
  const cfg = loadConfig({ MCP_TRANSPORT: "httpStream", MCP_AUTH_TOKEN: "" });
  const auth = createHttpAuthenticator(cfg);
  assert.ok(auth, "authenticator doit être actif pour capturer les en-têtes LibreChat");

  const anon = await auth(fakeReq({}));
  assert.deepEqual(anon, { authenticated: true });

  const withKey = await auth(fakeReq({ authorization: "Bearer my-glpi-user-token" }));
  assert.deepEqual(withKey, { authenticated: true, glpiUserToken: "my-glpi-user-token" });
});

test("createHttpAuthenticator : avec MCP_AUTH_TOKEN exige le jeton MCP et lit X-GLPI-User-Token", async () => {
  const cfg = loadConfig({ MCP_TRANSPORT: "httpStream", MCP_AUTH_TOKEN: "mcp-only" });
  const auth = createHttpAuthenticator(cfg);
  assert.ok(auth);

  assert.equal(await auth(fakeReq({ authorization: "Bearer wrong" })), undefined);
  assert.deepEqual(
    await auth(fakeReq({ authorization: "Bearer mcp-only", "x-glpi-user-token": "u-tok" })),
    { authenticated: true, glpiUserToken: "u-tok" },
  );
});

test("ScopeManager : isole les clients, caches et approbations par user_token", () => {
  const cfg = loadConfig({ GLPI_URL: "http://glpi.test", GLPI_APP_TOKEN: "app", GLPI_USER_TOKEN: "" });
  const defClient = new GlpiClient(cfg);
  const defScope = {
    client: defClient,
    service: new GlpiService(defClient, cfg),
    approval: new ApprovalStore(300),
  };
  const mgr = new ScopeManager(cfg, defScope, 2);

  assert.equal(mgr.resolve(undefined), defScope);
  const s1 = mgr.resolve({ authenticated: true, glpiUserToken: "tok-a" });
  const s2 = mgr.resolve({ authenticated: true, glpiUserToken: "tok-b" });
  assert.notEqual(s1, defScope);
  assert.notEqual(s1, s2);
  assert.equal(mgr.resolve({ authenticated: true, glpiUserToken: "tok-a" }), s1);
  assert.equal(s1.client.hasUserToken, true);
  assert.equal(defScope.client.hasUserToken, false);

  // Éviction LRU (maxScopes = 2)
  const s3 = mgr.resolve({ authenticated: true, glpiUserToken: "tok-c" });
  assert.equal(mgr.size, 2);
  assert.notEqual(s3, s2);
});

test("GlpiClient + getInstanceInfo : diagnostique l'absence de user_token sans Basic vide", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalled = 0;
  globalThis.fetch = (async () => {
    fetchCalled++;
    return new Response("{}", { status: 500 });
  }) as typeof fetch;

  try {
    const cfg = loadConfig({ GLPI_URL: "http://glpi.test", GLPI_APP_TOKEN: "app", GLPI_USER_TOKEN: "" });
    const client = new GlpiClient(cfg);
    await assert.rejects(() => client.getFullSession(), GlpiNotConfiguredError);
    assert.equal(fetchCalled, 0, "ne doit pas envoyer Authorization: Basic Og== quand aucun identifiant n'est défini");

    const svc = new GlpiService(client, cfg);
    const info = await svc.getInstanceInfo();
    assert.equal((info["instance"] as Record<string, unknown>)["has_app_token"], true);
    assert.equal((info["instance"] as Record<string, unknown>)["has_user_token"], false);
    assert.equal((info["session"] as Record<string, unknown>)["active"], false);
    assert.match(String((info["session"] as Record<string, unknown>)["error"]), /GLPI_USER_TOKEN|LibreChat/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
