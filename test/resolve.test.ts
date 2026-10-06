import { test } from "node:test";
import assert from "node:assert/strict";
import type { GlpiClient } from "../src/glpi/client.js";
import {
  NameResolver,
  enrichInPlace,
  fieldToItemtype,
  formatLabel,
} from "../src/glpi/resolve.js";

/** Client GLPI factice : sert des objets pré-enregistrés, compte les appels. */
function fakeClient(db: Record<string, Record<string, unknown>>) {
  const calls: string[] = [];
  const client = {
    calls,
    getItem: async (itemtype: string, id: number) => {
      calls.push(`${itemtype}/${id}`);
      const found = db[`${itemtype}/${id}`];
      if (!found) throw new Error(`404 ${itemtype}/${id}`);
      return found;
    },
  };
  return { client: client as unknown as GlpiClient, calls };
}

const DB = {
  "User/1": { id: 1, name: "rdupont", firstname: "Robin", realname: "DUPONT" },
  "User/2": { id: 2, name: "jdupont", firstname: "Jean", realname: "DUPONT" },
  "Group/10": { id: 10, name: "Support N1" },
  "Entity/3": { id: 3, name: "PORSCHE ROUEN", completename: "CAR LOVERS > PORSCHE ROUEN" },
  "ITILCategory/7": { id: 7, name: "DBS", completename: "Application(s) constructeur > DBS" },
};

test("fieldToItemtype : champs reconnus, exclus et formes préfixées", () => {
  assert.equal(fieldToItemtype("users_id_recipient"), "User");
  assert.equal(fieldToItemtype("users_id"), "User");
  assert.equal(fieldToItemtype("author_id"), "User");
  assert.equal(fieldToItemtype("groups_id_assign"), "Group");
  assert.equal(fieldToItemtype("entities_id"), "Entity");
  assert.equal(fieldToItemtype("itilcategories_id"), "ITILCategory");
  // rattachements polymorphes : jamais résolus (cible dans le champ itemtype voisin)
  assert.equal(fieldToItemtype("items_id"), null);
  assert.equal(fieldToItemtype("tickets_id"), null);
  assert.equal(fieldToItemtype("name"), null);
  // forme renvoyée par listSearchOptions : `glpi_tickets`.`users_id_recipient`
  assert.equal(fieldToItemtype("`glpi_tickets`.`users_id_recipient`"), "User");
});

test("formatLabel : utilisateur en « login (Prénom NOM) », entité/catégorie en chemin complet", () => {
  assert.equal(formatLabel("User", DB["User/1"]!, 1), "rdupont (Robin DUPONT)");
  assert.equal(formatLabel("User", { id: 9, name: "svc" }, 9), "svc");
  assert.equal(formatLabel("Entity", DB["Entity/3"]!, 3), "CAR LOVERS > PORSCHE ROUEN");
  assert.equal(formatLabel("ITILCategory", DB["ITILCategory/7"]!, 7), "Application(s) constructeur > DBS");
  assert.equal(formatLabel("Group", DB["Group/10"]!, 10), "Support N1");
});

test("enrichInPlace : ajoute les champs frères SANS retirer les identifiants", async () => {
  const { client } = fakeClient(DB);
  const resolver = new NameResolver(client);
  const ticket: Record<string, unknown> = {
    id: 123,
    name: "Impossible d'imprimer",
    status: 3,
    users_id_recipient: 1,
    users_id_lastupdater: 2,
    entities_id: 3,
    itilcategories_id: 7,
  };
  await enrichInPlace(resolver, ticket);

  // tout l'original est conservé
  assert.equal(ticket["users_id_recipient"], 1);
  assert.equal(ticket["status"], 3);
  assert.equal(ticket["name"], "Impossible d'imprimer");
  // et le contexte humain est ajouté
  assert.equal(ticket["users_id_recipient_name"], "rdupont (Robin DUPONT)");
  assert.equal(ticket["users_id_lastupdater_name"], "jdupont (Jean DUPONT)");
  assert.equal(ticket["entities_id_name"], "CAR LOVERS > PORSCHE ROUEN");
  assert.equal(ticket["itilcategories_id_name"], "Application(s) constructeur > DBS");
});

test("enrichInPlace : dédoublonne les appels et ne résout chaque cible qu'une fois", async () => {
  const { client, calls } = fakeClient(DB);
  const resolver = new NameResolver(client);
  const rows: Array<Record<string, unknown>> = [
    { id: 1, users_id_recipient: 1 },
    { id: 2, users_id_recipient: 1 },
    { id: 3, users_id_recipient: 1, users_id_lastupdater: 1 },
  ];
  await enrichInPlace(resolver, rows);
  assert.equal(rows[0]!["users_id_recipient_name"], "rdupont (Robin DUPONT)");
  assert.equal(rows[2]!["users_id_lastupdater_name"], "rdupont (Robin DUPONT)");
  assert.deepEqual(calls, ["User/1"], "un seul appel GLPI pour 4 occurrences");
});

test("enrichInPlace : descend dans les sous-éléments (suivis, tâches)", async () => {
  const { client } = fakeClient(DB);
  const resolver = new NameResolver(client);
  const timeline: Array<Record<string, unknown>> = [
    { kind: "followup", id: 900, users_id: 2, content: "..." },
    { kind: "task", id: 901, users_id: 1 },
  ];
  await enrichInPlace(resolver, timeline);
  assert.equal(timeline[0]!["users_id_name"], "jdupont (Jean DUPONT)");
  assert.equal(timeline[1]!["users_id_name"], "rdupont (Robin DUPONT)");
});

test("enrichInPlace : colonnes numériques de search/* résolues via le nom de champ", async () => {
  const { client } = fakeClient(DB);
  const resolver = new NameResolver(client);
  // Réponse brute de /search/Ticket : colonnes indexées par id d'option.
  const rows: Array<Record<string, unknown>> = [{ "2": 123, "1": "Titre", "12": 3, "4": 1, "5": 2 }];
  const names: Record<string, string> = { "4": "users_id_recipient", "5": "users_id_assign" };
  await enrichInPlace(resolver, rows, (k) => names[k] ?? null);
  assert.equal(rows[0]!["4"], 1, "l'identifiant brut reste présent");
  assert.equal(rows[0]!["4_name"], "rdupont (Robin DUPONT)");
  assert.equal(rows[0]!["5_name"], "jdupont (Jean DUPONT)");
  assert.equal(rows[0]!["12_name"], undefined, "un statut n'est pas un identifiant à résoudre");
});

test("enrichInPlace : cible inaccessible → best effort, aucun champ ajouté, aucune exception", async () => {
  const { client } = fakeClient(DB);
  const resolver = new NameResolver(client);
  const ticket: Record<string, unknown> = { id: 1, users_id_recipient: 999 };
  await enrichInPlace(resolver, ticket);
  assert.equal(ticket["users_id_recipient"], 999);
  assert.equal(ticket["users_id_recipient_name"], undefined);
});

test("enrichInPlace : valeurs multiples (liste d'identifiants) résolues et jointes", async () => {
  const { client } = fakeClient(DB);
  const resolver = new NameResolver(client);
  const row: Record<string, unknown> = { users_id_assign: [1, 2, 999] };
  await enrichInPlace(resolver, row);
  assert.equal(row["users_id_assign_name"], "rdupont (Robin DUPONT) ; jdupont (Jean DUPONT) ; #999");
});

test("NameResolver : valeurs invalides ignorées sans appel GLPI", async () => {
  const { client, calls } = fakeClient(DB);
  const resolver = new NameResolver(client);
  assert.equal(await resolver.label("User", 0), null);
  assert.equal(await resolver.label("User", -5), null);
  assert.equal(await resolver.label("User", 1.5), null);
  assert.deepEqual(calls, []);
});
