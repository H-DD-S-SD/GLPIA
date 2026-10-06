import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { GlpiClient } from "../src/glpi/client.js";

/** Fausse API GLPI : compte les appels reçus, sert des réponses fixes. */
function installFakeGlpi() {
  const calls: string[] = [];
  const original = globalThis.fetch;
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  globalThis.fetch = (async (input: unknown, init?: { method?: string }) => {
    const url = String(input);
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (url.includes("initSession")) return json({ session_token: "tok" });
    if (url.includes("getMyProfiles")) return json({ myprofiles: [{ id: 4, name: "Super-Admin" }] });
    if (url.includes("changeActiveProfile")) return json({});
    if (url.includes("changeActiveEntities")) return json({});
    if (/\/Ticket\/1(\?|$)/.test(url)) return json({ id: 1, name: "Impossible d'imprimer", users_id_recipient: 1 });
    if (url.includes("/ITILFollowup")) return json([{ id: 5, users_id: 1, content: "vu" }]);
    if (url.includes("listSearchOptions")) return json({ "1": { id: 1, name: "Titre", field: "name" } });
    return json({ error: `not found: ${url}` }, 404);
  }) as typeof fetch;

  return {
    calls,
    ticketCalls: () => calls.filter((c) => /\/Ticket\/1(\?|$)/.test(c)).length,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

/** Config GLPI de test, TTL de cache paramétrable. */
function testConfig(cacheTtlSec: number): ResolvedConfig {
  const cfg = loadConfig({
    GLPI_URL: "http://glpi.test",
    GLPI_VERSION: "10",
    GLPI_APP_TOKEN: "app",
    GLPI_USER_TOKEN: "user",
    GLPI_CACHE_TTL: String(Math.trunc(cacheTtlSec)),
  });
  return { ...cfg, glpi: { ...cfg.glpi, readCacheTtlSec: cacheTtlSec } };
}

test("cache lecture : deux lectures identiques ne produisent qu'un appel HTTP", async () => {
  const fake = installFakeGlpi();
  try {
    const client = new GlpiClient(testConfig(30));
    const a = await client.getItem("Ticket", 1);
    const b = await client.getItem("Ticket", 1);
    assert.equal(a["name"], b["name"]);
    assert.equal(fake.ticketCalls(), 1, "la seconde lecture vient du cache");
  } finally {
    fake.restore();
  }
});

test("cache lecture : {cache:false} force un aller-retour GLPI (chemin collecteur)", async () => {
  const fake = installFakeGlpi();
  try {
    const client = new GlpiClient(testConfig(30));
    await client.getItem("Ticket", 1, undefined, { cache: false });
    await client.getItem("Ticket", 1, undefined, { cache: false });
    assert.equal(fake.ticketCalls(), 2, "aucune mise en cache dans ce mode");
  } finally {
    fake.restore();
  }
});

test("cache lecture : GLPI_CACHE_TTL=0 désactive complètement le cache", async () => {
  const fake = installFakeGlpi();
  try {
    const client = new GlpiClient(testConfig(0));
    await client.getItem("Ticket", 1);
    await client.getItem("Ticket", 1);
    assert.equal(fake.ticketCalls(), 2);
    assert.equal(client.readCacheSize, 0);
  } finally {
    fake.restore();
  }
});

test("cache lecture : le TTL expire et la lecture suivante repart sur GLPI", async () => {
  const fake = installFakeGlpi();
  try {
    const client = new GlpiClient(testConfig(0.001)); // 1 ms
    await client.getItem("Ticket", 1);
    await new Promise((r) => setTimeout(r, 25));
    await client.getItem("Ticket", 1);
    assert.equal(fake.ticketCalls(), 2, "entrée périmée → nouvel appel");
  } finally {
    fake.restore();
  }
});

test("cache lecture : une écriture invalide le cache (pas de lecture périmée)", async () => {
  const fake = installFakeGlpi();
  try {
    const client = new GlpiClient(testConfig(300));
    await client.getItem("Ticket", 1);
    assert.equal(client.readCacheSize > 0, true, "une lecture est bien mise en cache");
    await client.addItem("ITILFollowup", [{ content: "x", items_id: 1, itemtype: "Ticket" }]);
    assert.equal(client.readCacheSize, 0, "l'écriture vide le cache");
    await client.getItem("Ticket", 1);
    assert.equal(fake.ticketCalls(), 2, "la lecture post-écriture retape GLPI");
  } finally {
    fake.restore();
  }
});

test("cache lecture : les objets rendus sont des copies (l'enrichissement ne pollue pas le cache)", async () => {
  const fake = installFakeGlpi();
  try {
    const client = new GlpiClient(testConfig(30));
    const first = await client.getItem("Ticket", 1);
    // L'appelant enrichit/modifie l'objet qu'il a reçu.
    first["users_id_recipient_name"] = "rdupont (Robin DUPONT)";
    const second = await client.getItem("Ticket", 1);
    assert.equal(second["users_id_recipient_name"], undefined, "la copie du cache est intacte");
    assert.equal(second["users_id_recipient"], 1);
    assert.equal(fake.ticketCalls(), 1);
  } finally {
    fake.restore();
  }
});

test("cache lecture : sous-éléments et options de recherche sont aussi mutualisés", async () => {
  const fake = installFakeGlpi();
  try {
    const client = new GlpiClient(testConfig(30));
    await client.getSubItems("Ticket", 1, "ITILFollowup");
    await client.getSubItems("Ticket", 1, "ITILFollowup");
    await client.listSearchOptions("Ticket");
    await client.listSearchOptions("Ticket");
    const fup = fake.calls.filter((c) => c.includes("/ITILFollowup")).length;
    const opts = fake.calls.filter((c) => c.includes("listSearchOptions")).length;
    assert.equal(fup, 1);
    assert.equal(opts, 1);
  } finally {
    fake.restore();
  }
});
