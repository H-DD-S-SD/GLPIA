import { test } from "node:test";
import assert from "node:assert/strict";
import type { GlpiClient } from "../src/glpi/client.js";
import type { ResolvedConfig } from "../src/config.js";
import { GlpiService } from "../src/service/service.js";

/** Options de recherche telles que GLPI les expose (ids non codés en dur). */
const SEARCH_OPTIONS: Record<string, Record<string, { id: number; field?: string; name?: string }>> = {
  Consumable: {
    "2": { id: 2, field: "id", name: "ID" },
    "6": { id: 6, field: "items_id", name: "Donné à" },
    "8": { id: 8, field: "name", name: "Modèle de consommable" },
    "122": { id: 122, field: "comment", name: "Commentaires sur les informations financières et administratives" },
  },
  Computer: {
    "1": { id: 1, field: "name", name: "Nom" },
    "70": { id: 70, field: "name", name: "Utilisateur" },
  },
};

interface FakeSpec {
  units: Array<Record<string, unknown>>;
  consumables: Record<number, Record<string, unknown>>;
  computers?: Array<Record<string, unknown>>;
  items?: Record<string, Record<string, unknown>>;
}

function fakeService(spec: FakeSpec) {
  const searchCalls: Array<{ itemtype: string; field: number; value: string }> = [];
  const client = {
    listSearchOptions: async (itemtype: string) => SEARCH_OPTIONS[itemtype] ?? {},
    search: async (
      itemtype: string,
      criteria: Array<{ field: number; searchtype: string; value: string }>,
    ) => {
      const c = criteria[0]!;
      searchCalls.push({ itemtype, field: c.field, value: c.value });
      if (itemtype === "Consumable") {
        return spec.units.filter((u) => String(u["6"]) === c.value);
      }
      if (itemtype === "Computer") {
        return c.value === "836" ? (spec.computers ?? []) : [];
      }
      return [];
    },
    getItem: async (itemtype: string, id: number) => {
      if (itemtype === "Consumable") {
        const u = spec.consumables[id];
        if (!u) throw new Error(`404 Consumable/${id}`);
        return u;
      }
      const item = spec.items?.[`${itemtype}/${id}`];
      if (!item) throw new Error(`404 ${itemtype}/${id}`);
      return item;
    },
  };
  const svc = new GlpiService(client as unknown as GlpiClient, {} as unknown as ResolvedConfig);
  return { svc, searchCalls };
}

const USER_836 = { id: 836, name: "rdupont", firstname: "Robin", realname: "DUPONT" };
const MODEL_7 = { id: 7, name: "DELL Pro Micro 1025897439", ref: "1J9NJB4", consumableitemtypes_id: 3, manufacturers_id: 5 };

function baseSpec(): FakeSpec {
  return {
    units: [
      { "2": 101, "6": 836, "8": "DELL Pro Micro 1025897439" },
      { "2": 102, "6": 836, "8": "DELL Pro Micro 1025897439" },
    ],
    consumables: {
      101: { id: 101, consumableitems_id: 7, itemtype: "User", items_id: 836, date_in: "2025-10-29", date_out: "2025-11-26" },
      102: { id: 102, consumableitems_id: 7, itemtype: "User", items_id: 836, date_in: "2025-10-29", date_out: "2025-11-26" },
    },
    items: {
      "User/836": USER_836,
      "ConsumableItem/7": MODEL_7,
      "ConsumableItemType/3": { id: 3, name: "Toner" },
    },
  };
}

test("consommables d'un utilisateur : remonte les unités données, modèle et dates", async () => {
  const { svc } = fakeService(baseSpec());
  const r = await svc.getUserConsumables(836);

  assert.equal(r["found"], true);
  assert.equal(r["total"], 2);
  assert.equal(r["direct_count"], 2);
  assert.equal(r["device_count"], 0);
  assert.deepEqual(r["user"], { id: 836, login: "rdupont", realname: "DUPONT", firstname: "Robin" });

  const first = (r["consumables"] as Array<Record<string, unknown>>)[0]!;
  assert.equal(first["id"], 101);
  assert.equal(first["via"], "user");
  assert.equal(first["itemtype"], "User");
  assert.equal(first["given_at"], "2025-11-26", "date_out = date de remise");
  assert.equal(first["stock_in_at"], "2025-10-29", "date_in = entrée en stock");
  const model = first["model"] as Record<string, unknown>;
  assert.equal(model["name"], "DELL Pro Micro 1025897439");
  assert.equal(model["ref"], "1J9NJB4");
  assert.equal(model["consumableitemtypes_id_name"], "Toner", "type de consommable résolu en libellé");
});

test("consommables d'un utilisateur : aucun recours aux commentaires administratifs", async () => {
  const { svc, searchCalls } = fakeService(baseSpec());
  const r = await svc.getUserConsumables(836);

  const consumableCalls = searchCalls.filter((c) => c.itemtype === "Consumable");
  assert.equal(consumableCalls.length > 0, true);
  assert.equal(consumableCalls.every((c) => c.field === 6), true, "filtre uniquement sur items_id");
  assert.equal(searchCalls.some((c) => c.field === 122), false, "le champ commentaire n'est jamais interrogé");

  const payload = JSON.stringify(r);
  assert.equal(payload.includes("comment"), false, "aucun champ commentaire dans la sortie");
});

test("consommables d'un utilisateur : inclut les unités données à ses postes", async () => {
  const spec = baseSpec();
  spec.computers = [{ "1": "PC-RDUPONT", "2": 500 }];
  spec.units.push({ "2": 103, "6": 500, "8": "Toner HP 26A" });
  spec.consumables[103] = {
    id: 103, consumableitems_id: 9, itemtype: "Computer", items_id: 500,
    date_in: "2025-11-19", date_out: "2025-11-19",
  };
  const items = spec.items as Record<string, Record<string, unknown>>;
  items["Computer/500"] = { id: 500, name: "PC-RDUPONT", serial: "5XWV4C4", otherserial: "HLDCHA-INFSR" };
  items["ConsumableItem/9"] = { id: 9, name: "Toner HP 26A", ref: "CF226A" };

  const { svc } = fakeService(spec);
  const r = await svc.getUserConsumables(836);

  assert.equal(r["total"], 3);
  assert.equal(r["direct_count"], 2);
  assert.equal(r["device_count"], 1);
  const device = (r["consumables"] as Array<Record<string, unknown>>).find((u) => u["id"] === 103)!;
  assert.equal(device["via"], "device");
  assert.equal(device["given_to_id"], 500);
  assert.equal((device["device"] as Record<string, unknown>)["name"], "PC-RDUPONT");
  assert.equal((device["device"] as Record<string, unknown>)["serial"], "5XWV4C4");
});

test("consommables d'un utilisateur : garde d'itemtype (collision id user/poste)", async () => {
  const spec = baseSpec();
  spec.units = [{ "2": 104, "6": 836 }];
  spec.consumables = { 104: { id: 104, itemtype: "Computer", items_id: 836, consumableitems_id: 7 } };

  const { svc } = fakeService(spec);
  const r = await svc.getUserConsumables(836, { includeDevices: false });
  assert.equal(r["total"], 0, "unité attribuée à un poste homonyme exclue");
  assert.equal(r["found"], false);
});

test("consommables d'un utilisateur : include_devices=false n'interroge pas les postes", async () => {
  const spec = baseSpec();
  spec.computers = [{ "1": "PC-RDUPONT", "2": 500 }];
  const { svc, searchCalls } = fakeService(spec);

  await svc.getUserConsumables(836, { includeDevices: false });
  assert.equal(searchCalls.some((c) => c.itemtype === "Computer"), false, "aucune recherche de poste");

  const second = fakeService(spec);
  await second.svc.getUserConsumables(836);
  assert.equal(second.searchCalls.some((c) => c.itemtype === "Computer"), true, "les postes sont interrogés par défaut");
});

test("consommables d'un utilisateur : unité illisible → best effort, pas d'exception", async () => {
  const spec = baseSpec();
  spec.units = [{ "2": 105, "6": 836 }];
  spec.consumables = {};
  const { svc } = fakeService(spec);

  const r = await svc.getUserConsumables(836, { includeDevices: false });
  const unit = (r["consumables"] as Array<Record<string, unknown>>)[0]!;
  assert.equal(unit["id"], 105);
  assert.equal(unit["via"], "user");
  assert.equal(unit["given_at"], undefined);
});

test("consommables d'un utilisateur : identifiant invalide refusé", async () => {
  const { svc } = fakeService(baseSpec());
  await assert.rejects(() => svc.getUserConsumables(0), /invalide/);
  await assert.rejects(() => svc.getUserConsumables(-3), /invalide/);
});
