import { test } from "node:test";
import assert from "node:assert/strict";
import type http from "node:http";
import { GlpiClient, GlpiError, GlpiNotConfiguredError, GlpiService } from "@pablo/glpi-api";
import { loadConfig, toGlpiClientConfig, toGlpiServiceOptions } from "../src/config.js";
import { ApprovalStore } from "../src/mcp/approval.js";
import {
  ScopeManager,
  createHttpAuthenticator,
  extractGlpiUserToken,
  extractReadOnlyOverride,
  isEffectiveReadOnly,
} from "../src/mcp/scopes.js";

function fakeReq(
  headers: Record<string, string | string[] | undefined>,
  url = "/mcp",
): http.IncomingMessage {
  return { headers, url } as unknown as http.IncomingMessage;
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
    extractGlpiUserToken(fakeReq({ "user-token": "tok-direct" }), { allowBearerAndApiKey: false }),
    "tok-direct",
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

test("extractReadOnlyOverride & isEffectiveReadOnly : durcit uniquement vers la lecture seule", () => {
  assert.equal(extractReadOnlyOverride(fakeReq({})), false);
  assert.equal(extractReadOnlyOverride(fakeReq({ "x-glpi-readonly": "true" })), true);
  assert.equal(extractReadOnlyOverride(fakeReq({ "x-glpi-readonly": "1" })), true);
  assert.equal(extractReadOnlyOverride(fakeReq({ "x-glpi-readonly": "false" })), false);
  assert.equal(extractReadOnlyOverride(fakeReq({}, "/mcp?readonly=true")), true);
  assert.equal(extractReadOnlyOverride(fakeReq({}, "/mcp?foo=bar&readonly=1")), true);
  assert.equal(extractReadOnlyOverride(fakeReq({}, "/mcp?readonly=false")), false);

  const cfgWritable = loadConfig({ GLPI_URL: "http://glpi.test", GLPI_READONLY: "false" });
  const cfgReadOnly = loadConfig({ GLPI_URL: "http://glpi.test", GLPI_READONLY: "true" });

  assert.equal(isEffectiveReadOnly(cfgWritable, {}), false);
  assert.equal(isEffectiveReadOnly(cfgWritable, { readOnly: true }), true);
  assert.equal(isEffectiveReadOnly(cfgReadOnly, { readOnly: false }), true, "ne peut jamais affaiblir GLPI_READONLY=true");
  assert.equal(isEffectiveReadOnly(cfgReadOnly, { readOnly: true }), true);
});

test("createHttpAuthenticator : sans MCP_AUTH_TOKEN propage user_token et option readonly frontend", async () => {
  const cfg = loadConfig({ GLPI_URL: "http://glpi.test", MCP_TRANSPORT: "httpStream", MCP_AUTH_TOKEN: "" });
  const auth = createHttpAuthenticator(cfg);
  assert.ok(auth, "authenticator doit être actif pour capturer les en-têtes frontend");
  if (!auth) throw new Error("authenticator manquant");

  const anon = await auth(fakeReq({}));
  assert.deepEqual(anon, { authenticated: true });

  const withKey = await auth(fakeReq({ authorization: "Bearer my-glpi-user-token" }));
  assert.deepEqual(withKey, { authenticated: true, glpiUserToken: "my-glpi-user-token" });

  const withHeaderRo = await auth(
    fakeReq({ authorization: "Bearer my-glpi-user-token", "x-glpi-readonly": "true" }),
  );
  assert.deepEqual(withHeaderRo, {
    authenticated: true,
    glpiUserToken: "my-glpi-user-token",
    readOnly: true,
  });

  const withQueryRo = await auth(fakeReq({ "x-glpi-user-token": "u-tok" }, "/mcp?readonly=true"));
  assert.deepEqual(withQueryRo, {
    authenticated: true,
    glpiUserToken: "u-tok",
    readOnly: true,
  });
});

test("createHttpAuthenticator : avec MCP_AUTH_TOKEN exige le jeton MCP et lit X-GLPI-User-Token + X-GLPI-Readonly", async () => {
  const cfg = loadConfig({ GLPI_URL: "http://glpi.test", MCP_TRANSPORT: "httpStream", MCP_AUTH_TOKEN: "mcp-only" });
  const auth = createHttpAuthenticator(cfg);
  assert.ok(auth);
  if (!auth) throw new Error("authenticator manquant");

  assert.equal(await auth(fakeReq({ authorization: "Bearer wrong" })), undefined);
  assert.deepEqual(
    await auth(
      fakeReq({
        authorization: "Bearer mcp-only",
        "x-glpi-user-token": "u-tok",
        "x-glpi-readonly": "true",
      }),
    ),
    { authenticated: true, glpiUserToken: "u-tok", readOnly: true },
  );
});

test("ScopeManager : isole par user_token, exige MISSING_USER_TOKEN et évince par LRU + TTL inactivité", async () => {
  const cfg = loadConfig({ GLPI_URL: "http://glpi.test", GLPI_APP_TOKEN: "app" });
  const defClient = new GlpiClient(toGlpiClientConfig(cfg));
  const defScope = {
    client: defClient,
    service: new GlpiService(defClient, toGlpiServiceOptions(cfg)),
    approval: new ApprovalStore(300),
  };

  let fakeNow = 1_000_000;
  const mgr = new ScopeManager(cfg, defScope, {
    maxScopes: 2,
    idleTtlSec: 60,
    now: () => fakeNow,
  });

  try {
    assert.equal(mgr.resolve(undefined), defScope);

    assert.throws(
      () => mgr.requireUserScope(undefined),
      (err: unknown) => err instanceof GlpiError && err.code === "MISSING_USER_TOKEN" && err.status === 401,
    );

    const s1 = mgr.requireUserScope({ authenticated: true, glpiUserToken: "tok-a" });
    const s2 = mgr.requireUserScope({ authenticated: true, glpiUserToken: "tok-b" });
    assert.notEqual(s1, defScope);
    assert.notEqual(s1, s2);
    assert.equal(mgr.resolve({ authenticated: true, glpiUserToken: "tok-a" }), s1);
    assert.equal(s1.client.hasUserToken, true);
    assert.equal(defScope.client.hasUserToken, false);

    // Éviction LRU (maxScopes = 2)
    const s3 = mgr.resolve({ authenticated: true, glpiUserToken: "tok-c" });
    assert.equal(mgr.size, 2);
    assert.notEqual(s3, s2);

    // Expiration d'inactivité (idleTtlSec = 60)
    let killCount = 0;
    const origKill = s1.client.killSession.bind(s1.client);
    s1.client.killSession = async () => {
      killCount++;
      await origKill().catch(() => undefined);
    };

    fakeNow += 30_000;
    mgr.resolve({ authenticated: true, glpiUserToken: "tok-c" }); // rafraîchit tok-c
    fakeNow += 35_000; // tok-a a 65s d'inactivité -> évincé, tok-c a 35s -> conservé
    const evicted = mgr.sweepIdle();
    assert.equal(evicted, 1);
    assert.equal(mgr.size, 1);
    assert.equal(killCount, 1);
  } finally {
    await mgr.closeAll();
  }
});

test("GlpiClient + getInstanceInfo : diagnostique l'absence de user_token sans requête HTTP", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalled = 0;
  globalThis.fetch = (async () => {
    fetchCalled++;
    return new Response("{}", { status: 500 });
  }) as typeof fetch;

  try {
    const cfg = loadConfig({ GLPI_URL: "http://glpi.test", GLPI_APP_TOKEN: "app" });
    const client = new GlpiClient(toGlpiClientConfig(cfg));
    await assert.rejects(() => client.getFullSession(), GlpiNotConfiguredError);
    assert.equal(fetchCalled, 0, "ne doit pas envoyer de requête HTTP sans user_token");

    const svc = new GlpiService(client, toGlpiServiceOptions(cfg));
    const info = await svc.getInstanceInfo();
    assert.equal(info.instance.has_app_token, true);
    assert.equal(info.instance.has_user_token, false);
    assert.equal(info.session.active, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
