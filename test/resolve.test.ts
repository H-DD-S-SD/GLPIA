import { test } from "node:test";
import assert from "node:assert/strict";
import type { GlpiClient } from "../src/glpi/client.js";
import type { ResolvedConfig } from "../src/config.js";
import {
  NameResolver,
  enrichInPlace,
  fieldToItemtype,
  formatLabel,
} from "../src/glpi/resolve.js";
import { SearchFieldMapper } from "../src/glpi/searchMap.js";
import { GlpiService } from "../src/service/service.js";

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

/** Métadonnées réalistes de /listSearchOptions/Ticket (extraits de la prod). */
const TICKET_OPTIONS = {
  "1": { id: 1, name: "Titre", field: "name", linkfield: "name", datatype: "itemlink" },
  "2": { id: 2, name: "ID", field: "id", linkfield: "id", datatype: "number" },
  "3": { id: 3, name: "Priorité", field: "priority", linkfield: "priority" },
  "4": { id: 4, name: "Demandeur", field: "name", table: "glpi_users", linkfield: "users_id", datatype: "dropdown" },
  "5": { id: 5, name: "Technicien", field: "name", table: "glpi_users", linkfield: "users_id", datatype: "dropdown" },
  "7": { id: 7, name: "Catégorie", field: "completename", linkfield: "itilcategories_id", datatype: "dropdown" },
  "8": { id: 8, name: "Demandeur", field: "users_id_recipient", linkfield: "users_id", datatype: "dropdown" },
  "31": { id: 31, name: "Type", field: "type", table: "glpi_ticketsatisfactions", linkfield: "ticketsatisfactions_id", datatype: "specific" },
  "80": { id: 80, name: "Entité", field: "completename", linkfield: "entities_id", datatype: "dropdown" },
};

test("fieldNameById : la clé étrangère (linkfield) prime sur la colonne d'affichage", async () => {
  const client = { listSearchOptions: async () => TICKET_OPTIONS } as unknown as GlpiClient;
  const mapper = new SearchFieldMapper(client);

  // Listes déroulantes : `field` vaut name/completename, l'identifiant est dans linkfield.
  assert.equal(await mapper.fieldNameById("Ticket", 4), "users_id");
  assert.equal(await mapper.fieldNameById("Ticket", 5), "users_id");
  assert.equal(await mapper.fieldNameById("Ticket", 7), "itilcategories_id");
  assert.equal(await mapper.fieldNameById("Ticket", 80), "entities_id");
  // Colonnes non identifiantes : comportement d'origine (champ d'affichage).
  assert.equal(await mapper.fieldNameById("Ticket", 1), "name");
  assert.equal(await mapper.fieldNameById("Ticket", 31), "type", "linkfield inconnu → repli sur field");
  assert.equal(await mapper.fieldNameById("Ticket", 999), null);
});

test("searchTickets : les colonnes numériques reçoivent le libellé du demandeur", async () => {
  const client = {
    listSearchOptions: async (itemtype: string) => (itemtype === "Ticket" ? TICKET_OPTIONS : {}),
    search: async () => [
      { "1": "saphir se deconnecte", "2": 32888, "3": 3, "4": "1534", "7": "Application(s) constructeur > Saphir" },
    ],
    getItem: async (itemtype: string, id: number) => {
      if (itemtype === "User" && id === 1534) {
        return { id, name: "jean.mace", firstname: "Jean", realname: "MACE" };
      }
      throw new Error(`404 ${itemtype}/${id}`);
    },
  } as unknown as GlpiClient;
  const service = new GlpiService(client, {} as unknown as ResolvedConfig);

  const rows = await service.searchTickets({ requesterUserId: 1534, limit: 2 });
  const row = rows[0]!;
  assert.equal(row["4"], "1534", "l'identifiant brut reste présent");
  assert.equal(row["4_name"], "jean.mace (Jean MACE)", "le demandeur est nommé");
  // GLPI renvoie déjà le libellé de la catégorie : rien à résoudre, rien à ajouter.
  assert.equal(row["7"], "Application(s) constructeur > Saphir");
  assert.equal(row["7_name"], undefined);
  assert.equal(row["3_name"], undefined, "une priorité n'est pas un identifiant à résoudre");
});

/**
 * Métadonnées réalistes de /listSearchOptions/User (extraits de la prod) :
 * plusieurs options partagent le même nom de champ. GLPI liste d'abord les
 * colonnes de la table de l'item lui-même (« ID » → glpi_users.id), puis
 * celles des tables jointes (« Nombre de documents » → glpi_documents_items.id,
 * datatype count). Seul le PREMIER doit gagner.
 */
const USER_OPTIONS = {
  "1": { id: 1, name: "Identifiant", field: "name", uid: "User.name", table: "glpi_users", datatype: "itemlink" },
  "2": { id: 2, name: "ID", field: "id", uid: "User.id", table: "glpi_users", datatype: "number" },
  "5": { id: 5, name: "E-mails", field: "email", uid: "User.UserEmail.email", table: "glpi_useremails", datatype: "email" },
  "30": { id: 30, name: "Annuaire LDAP d'authentification", field: "name", uid: "User.AuthLDAP.name", table: "glpi_authldaps", datatype: "dropdown" },
  "119": { id: 119, name: "Nombre de documents", field: "id", uid: "User.Document_Item.id", table: "glpi_documents_items", datatype: "count" },
};

test("resolveFieldId : premier gagnant, les compteurs joints ne volent pas les colonnes de l'item", async () => {
  const client = { listSearchOptions: async () => USER_OPTIONS } as unknown as GlpiClient;
  const mapper = new SearchFieldMapper(client);

  // « id » : 2 (glpi_users.id) doit gagner, pas 119 (compteur de documents).
  assert.equal(await mapper.resolveFieldId("User", "id"), 2);
  assert.equal(await mapper.resolveFieldId("User", "2"), 2, "un id numérique reste résoluble");
  assert.equal(await mapper.resolveFieldId("User", "User.id"), 2, "la forme uid complète aussi");
  // « name » : 1 (Identifiant) doit gagner, pas 30 (Annuaire LDAP).
  assert.equal(await mapper.resolveFieldId("User", "name"), 1);
  // La résolution par libellé est insensible aux accents/casse et lève si absent.
  assert.equal(await mapper.resolveByLabel("User", "Annuaire LDAP d'authentification"), 30);
  await assert.rejects(() => mapper.resolveByLabel("User", "Champ inexistant"));
});
