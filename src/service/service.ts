import type { GlpiClient } from "../glpi/client.js";
import type { ResolvedConfig } from "../config.js";
import { SearchFieldMapper, TICKET_FIELD_ALIASES } from "../glpi/searchMap.js";
import { enrichInPlace, NameResolver } from "../glpi/resolve.js";
import {
  IMPACT_LABELS,
  PRIORITY_LABELS,
  TICKET_STATUS_LABELS,
  TICKET_TYPE_LABELS,
  TicketUserType,
  type LogEntry,
  type TicketRef,
  type TimelineItem,
} from "../glpi/types.js";

export interface SearchCriterion {
  /** Nom de champ lisible, id numérique, ou libellé. */
  field: string | number;
  searchtype?: "contains" | "equals" | "notequals" | "is" | "isnot" | "under" | "notunder" | "morethan" | "lessthan";
  value: string | number;
  link?: "AND" | "OR" | "AND NOT" | "OR NOT";
}

export interface TicketSearchOptions {
  query?: string;
  statuses?: number[];
  types?: number[];
  assignedToUserId?: number;
  requesterUserId?: number;
  categoryId?: number;
  dateFrom?: string;
  dateSince?: string; // date_mod >= (ISO)
  limit?: number;
  sort?: string;
  order?: "ASC" | "DESC";
  criteria?: SearchCriterion[];
  /**
   * Résolution des identifiants en libellés (champs frères `<champ>_name`).
   * Actif par défaut — le collecteur d'événements le désactive pour ne pas
   * multiplier les appels GLPI sur un lot de 200 tickets.
   */
  enrich?: boolean;
}

/**
 * Couche de service métier GLPI.
 *
 * Elle demeure totalement agnostique du protocole MCP et fournit des méthodes
 * typées orientées métier (tickets, utilisateurs, matériels…). C'est ici que
 * vit toute la logique ; la couche MCP ne fait que brancher des outils dessus.
 */
export class GlpiService {
  readonly fields: SearchFieldMapper;
  readonly resolver: NameResolver;

  constructor(
    readonly client: GlpiClient,
    readonly cfg: ResolvedConfig,
  ) {
    this.fields = new SearchFieldMapper(client);
    this.resolver = new NameResolver(client);
  }

  /**
   * Résout EN PLACE les identifiants de la réponse (champs frères `<champ>_name`)
   * sans rien retirer : l'appelant conserve l'intégralité des données GLPI.
   * Best effort : une cible inaccessible est simplement laissée en identifiant.
   */
  private async enrich<T>(value: T): Promise<T> {
    await enrichInPlace(this.resolver, value);
    return value;
  }

  /**
   * Idem pour une réponse de `search/*`, dont les colonnes sont indexées par
   * l'identifiant numérique de l'option de recherche (`"4"`, `"5"`, `"19"`…) :
   * on rétablit d'abord le nom de champ, puis on résout les identifiants.
   */
  private async enrichSearchRows<T extends Array<Record<string, unknown>>>(itemtype: string, rows: T): Promise<T> {
    const ids = new Set<number>();
    for (const r of rows) {
      for (const k of Object.keys(r)) if (/^\d+$/.test(k)) ids.add(Number(k));
    }
    const byKey = new Map<string, string>();
    await Promise.all(
      [...ids].map(async (id) => {
        const name = await this.fields.fieldNameById(itemtype, id).catch(() => null);
        if (name) byKey.set(String(id), name);
      }),
    );
    await enrichInPlace(this.resolver, rows, (key) => byKey.get(key) ?? null);
    return rows;
  }

  // ===================== LECTURE =====================

  async getTicket(id: number, opts: { withIncidents?: boolean } = {}): Promise<TicketRef> {
    const ticket = (await this.client.getItem("Ticket", id, {
      with_documents: 0,
      with_contracts: 0,
      with_softwares: 0,
    })) as TicketRef;
    return this.enrich(ticket);
  }

  async searchTickets(opts: TicketSearchOptions = {}): Promise<Array<Record<string, unknown>>> {
    const criteria: SearchCriterion[] = [...(opts.criteria ?? [])];

    // Critère texte libre : champ name (intitulé).
    if (opts.query) {
      criteria.push({ field: "name", searchtype: "contains", value: opts.query, link: criteria.length ? "AND" : undefined });
    }
    // Statuts : le moteur GLPI gère la multi-sélection sur status.
    if (opts.statuses?.length) {
      criteria.push({ field: "status", searchtype: "equals", value: opts.statuses.join("|"), link: criteria.length ? "AND" : undefined });
    }
    if (opts.types?.length) {
      criteria.push({ field: "type", searchtype: "equals", value: opts.types.join("|"), link: criteria.length ? "AND" : undefined });
    }
    if (opts.assignedToUserId) {
      criteria.push({ field: "users_id_assign", searchtype: "equals", value: opts.assignedToUserId, link: criteria.length ? "AND" : undefined });
    }
    if (opts.requesterUserId) {
      criteria.push({ field: "users_id_recipient", searchtype: "equals", value: opts.requesterUserId, link: criteria.length ? "AND" : undefined });
    }
    if (opts.categoryId) {
      criteria.push({ field: "itilcategories_id", searchtype: "under", value: opts.categoryId, link: criteria.length ? "AND" : undefined });
    }
    if (opts.dateFrom) {
      criteria.push({ field: "date", searchtype: "is", value: opts.dateFrom, link: criteria.length ? "AND" : undefined });
    }
    if (opts.dateSince) {
      // GLPI attend le format "YYYY-MM-DD HH:MM:SS" et un opérateur >.
      criteria.push({
        field: "date_mod",
        searchtype: "morethan",
        value: opts.dateSince.replace("T", " ").replace(/(\.\d+)?Z$/, "").replace(/([+-]\d{2}:\d{2})$/, ""),
        link: criteria.length ? "AND" : undefined,
      });
    }

    const resolved = (await Promise.all(
      criteria.map(async (c) => ({
        field: await this.fields.resolveFieldId("Ticket", TICKET_FIELD_ALIASES[String(c.field).toLowerCase()] ?? c.field),
        searchtype: c.searchtype ?? "contains",
        value: String(c.value),
        link: c.link,
      })),
    )).filter((c) => c.field !== null) as Array<{ field: number; searchtype: string; value: string; link?: "AND" | "OR" | "AND NOT" | "OR NOT" }>;

    const displayFields = ["name", "status", "priority", "type", "date", "date_mod", "itilcategories_id", "entities_id"];
    const forcedisplay = await this.fields.resolveForcedDisplay(
      "Ticket",
      displayFields.map((f) => TICKET_FIELD_ALIASES[f] ?? f),
    );
    const sortId = opts.sort ? await this.fields.resolveFieldId("Ticket", TICKET_FIELD_ALIASES[opts.sort.toLowerCase()] ?? opts.sort) : undefined;

    const rows = await this.client.search("Ticket", resolved, {
      forcedisplay,
      range: `0-${(opts.limit ?? 50) - 1}`,
      sort: sortId ?? undefined,
      order: opts.order ?? "DESC",
    });
    return opts.enrich === false ? rows : this.enrichSearchRows("Ticket", rows);
  }

  async getFollowups(ticketId: number, enrich = true): Promise<Array<Record<string, unknown>>> {
    const rows = await this.client.getSubItems("Ticket", ticketId, "ITILFollowup");
    return enrich ? this.enrich(rows) : rows;
  }

  async getTasks(ticketId: number, enrich = true): Promise<Array<Record<string, unknown>>> {
    const rows = await this.client.getSubItems("Ticket", ticketId, "TicketTask");
    return enrich ? this.enrich(rows) : rows;
  }

  async getSolutions(ticketId: number, enrich = true): Promise<Array<Record<string, unknown>>> {
    const rows = await this.client.getSubItems("Ticket", ticketId, "ITILSolution");
    return enrich ? this.enrich(rows) : rows;
  }

  async getDocuments(ticketId: number, enrich = true): Promise<Array<Record<string, unknown>>> {
    const rows = await this.client.getSubItems("Ticket", ticketId, "Document_Item");
    return enrich ? this.enrich(rows) : rows;
  }

  async getValidations(ticketId: number): Promise<Array<Record<string, unknown>>> {
    return this.enrich(await this.client.getSubItems("Ticket", ticketId, "Ticket_Validation"));
  }

  /**
   * Timeline complète et ordonnée d'un ticket : suivis + tâches + solutions
   * + documents, triés par date croissante.
   */
  async getTimeline(ticketId: number): Promise<TimelineItem[]> {
    const [fups, tasks, sols, docs] = await Promise.all([
      this.getFollowups(ticketId, false),
      this.getTasks(ticketId, false),
      this.getSolutions(ticketId, false),
      this.getDocuments(ticketId, false),
    ]);
    const items: TimelineItem[] = [];
    for (const f of fups)
      items.push({
        ...(f as unknown as TimelineItem),
        kind: "followup",
        // Un suivi privé est la « note privée » de GLPI : le distinguer
        // explicitement, sinon un agent le prend pour un échange public et
        // peut recopier au client des informations internes (identifiants,
        // mots de passe — usage courant sur cette instance).
        heading: Number((f as Record<string, unknown>)["is_private"]) === 1 ? "Note privée" : "Suivi",
      });
    for (const t of tasks)
      items.push({ ...(t as unknown as TimelineItem), kind: "task", heading: "Tâche" });
    for (const s of sols)
      items.push({ ...(s as unknown as TimelineItem), kind: "solution", heading: "Solution" });
    for (const d of docs)
      items.push({ ...(d as unknown as TimelineItem), kind: "document", heading: "Document" });
    items.sort((a, b) => String(a.date ?? "").localeCompare(String(b.date ?? "")));
    return this.enrich(items);
  }

  async getHistory(ticketId: number): Promise<LogEntry[]> {
    const r = await this.client.getSubItems("Ticket", ticketId, "Log");
    return this.enrich(r as unknown as LogEntry[]);
  }

  // ===================== RECHERCHES GÉNÉRIQUES =====================

  async searchUsers(query?: string, limit = 20): Promise<Array<Record<string, unknown>>> {
    const criteria: SearchCriterion[] = [];
    if (query) {
      criteria.push({ field: "name", searchtype: "contains", value: query, link: undefined });
      criteria.push({ field: "realname", searchtype: "contains", value: query, link: "OR" });
      criteria.push({ field: "firstname", searchtype: "contains", value: query, link: "OR" });
    }
    const resolved = (await Promise.all(criteria.map(async (c) => ({
      field: await this.fields.resolveFieldId("User", c.field as string),
      searchtype: c.searchtype ?? "contains",
      value: String(c.value),
      link: c.link,
    })))).filter((c) => c.field !== null) as Array<{ field: number; searchtype: string; value: string; link?: "AND" | "OR" | "AND NOT" | "OR NOT" }>;
    const forced = await this.fields.resolveForcedDisplay("User", ["id", "name", "realname", "firstname", "email"]);
    return this.enrichSearchRows("User", await this.client.search("User", resolved, { forcedisplay: forced, range: `0-${limit - 1}` }));
  }

  /**
   * Fiche utilisateur GLPI, complétée par ce que la ressource `User` n'expose
   * pas elle-même :
   *  - les emails : en GLPI 10/11 ils vivent dans `glpi_useremails` (table
   *    liée) et la fiche User ne les porte pas, alors que c'est l'information
   *    la plus utile en exploitation ;
   *  - le nom de l'annuaire LDAP d'authentification, lu par l'option de
   *    recherche car `auths_id` n'est pas résoluble directement (`AuthLDAP/<id>`
   *    répond 403 au token API — vérifié sur la prod).
   *
   * ⚠️ Les attributs de l'annuaire affichés par l'onglet « Informations LDAP »
   * (mail, title, department, company, memberof, userprincipalname...) ne sont
   * PAS stockés par GLPI : cet onglet interroge l'annuaire au moment du rendu
   * et aucun endpoint REST ne les expose. Les lire par ADSI, jamais ici.
   */
  async getUser(id: number): Promise<Record<string, unknown>> {
    const user = await this.enrich(await this.client.getItem("User", id));
    await this.attachUserEmails(user, id);
    await this.attachAuthLdapName(user, id);
    return user;
  }

  /** Emails de l'utilisateur (`UserEmail`), absents de la ressource `User`. */
  private async attachUserEmails(user: Record<string, unknown>, id: number): Promise<void> {
    try {
      const rows = await this.client.getSubItems("User", id, "UserEmail");
      // Selon la version, le sous-endpoint peut rendre la table entière :
      // ne garder que les lignes rattachées à CET utilisateur.
      const mine = rows.filter((r) => Number(r["users_id"] ?? id) === id);
      const emails = [
        ...new Set(
          mine.map((r) => (typeof r["email"] === "string" ? r["email"].trim() : "")).filter((e) => e.length > 0),
        ),
      ];
      if (emails.length === 0) return;
      user["emails"] = emails;
      const isDefault = mine.find(
        (r) => Number(r["is_default"]) === 1 && typeof r["email"] === "string" && r["email"].trim().length > 0,
      );
      user["email"] = ((isDefault?.["email"] as string | undefined) ?? emails[0] ?? "").trim();
    } catch {
      /* table des emails inaccessible : la fiche reste utilisable telle quelle */
    }
  }

  /** Nom de l'annuaire LDAP d'authentification, posé à côté de `auths_id`. */
  private async attachAuthLdapName(user: Record<string, unknown>, id: number): Promise<void> {
    const authsId = Number(user["auths_id"]);
    if (!Number.isInteger(authsId) || authsId <= 0) return;
    try {
      // L'option de l'annuaire LDAP porte le champ d'affichage `name` (comme
      // l'identifiant de connexion) : seule la résolution par LIBELLÉ est sûre.
      const ldapField = await this.fields.resolveByLabel("User", "Annuaire LDAP d'authentification");
      const idField = await this.fields.resolveFieldId("User", "id");
      if (idField === null) return;
      const rows = await this.client.search(
        "User",
        [{ field: idField, searchtype: "equals", value: String(id) }],
        { forcedisplay: [idField, ldapField], range: "0-0" },
      );
      const row = rows[0] ?? {};
      // Garde-fou : si le champ « id » résolu n'était pas le bon, la ligne ne
      // correspondrait pas à l'utilisateur demandé. On n'invente rien.
      if (Number(row[String(idField)] ?? id) !== id) return;
      const direct = row[String(ldapField)];
      let label = typeof direct === "string" ? direct.trim() : "";
      if (!label) {
        // GLPI peut joindre des colonnes supplémentaires : prendre la première
        // valeur texte non numérique de la ligne.
        for (const [k, v] of Object.entries(row)) {
          if (k === String(ldapField)) continue;
          const s = typeof v === "string" ? v.trim() : "";
          if (s && !/^\d+$/.test(s)) {
            label = s;
            break;
          }
        }
      }
      if (label) user["auths_id_name"] = label;
    } catch {
      /* annuaire non lisible par le token : `auths_id` brut suffit */
    }
  }

  async getGroup(id: number): Promise<Record<string, unknown>> {
    return this.enrich(await this.client.getItem("Group", id));
  }

  async searchGroups(query?: string, limit = 20): Promise<Array<Record<string, unknown>>> {
    const criteria: SearchCriterion[] = [];
    if (query) criteria.push({ field: "name", searchtype: "contains", value: query });
    const resolved = (await Promise.all(criteria.map(async (c) => ({
      field: await this.fields.resolveFieldId("Group", String(c.field)),
      searchtype: c.searchtype ?? "contains",
      value: String(c.value),
    })))).filter((c) => c.field !== null) as Array<{ field: number; searchtype: string; value: string }>;
    return this.enrichSearchRows("Group", await this.client.search("Group", resolved, { range: `0-${limit - 1}` }));
  }

  async searchEntities(query?: string, limit = 20): Promise<Array<Record<string, unknown>>> {
    const criteria: SearchCriterion[] = [];
    if (query) criteria.push({ field: "name", searchtype: "contains", value: query });
    const resolved = (await Promise.all(criteria.map(async (c) => ({
      field: await this.fields.resolveFieldId("Entity", String(c.field)),
      searchtype: c.searchtype ?? "contains",
      value: String(c.value),
    })))).filter((c) => c.field !== null) as Array<{ field: number; searchtype: string; value: string }>;
    return this.enrichSearchRows("Entity", await this.client.search("Entity", resolved, { range: `0-${limit - 1}` }));
  }

  async searchAssets(itemtype: string, query?: string, limit = 20): Promise<Array<Record<string, unknown>>> {
    const criteria: SearchCriterion[] = [];
    if (query) criteria.push({ field: "name", searchtype: "contains", value: query });
    const resolved = (await Promise.all(criteria.map(async (c) => ({
      field: await this.fields.resolveFieldId(itemtype, "name"),
      searchtype: "contains",
      value: String(c.value),
    })))).filter((c) => c.field !== null) as Array<{ field: number; searchtype: string; value: string }>;
    return this.enrichSearchRows(itemtype, await this.client.search(itemtype, resolved, { range: `0-${limit - 1}` }));
  }

  async searchCategories(query?: string, limit = 20): Promise<Array<Record<string, unknown>>> {
    const criteria: SearchCriterion[] = [];
    if (query) criteria.push({ field: "name", searchtype: "contains", value: query });
    const resolved = (await Promise.all(criteria.map(async (c) => ({
      field: await this.fields.resolveFieldId("ITILCategory", String(c.field)),
      searchtype: c.searchtype ?? "contains",
      value: String(c.value),
    })))).filter((c) => c.field !== null) as Array<{ field: number; searchtype: string; value: string }>;
    return this.enrichSearchRows("ITILCategory", await this.client.search("ITILCategory", resolved, { range: `0-${limit - 1}` }));
  }

  // ===================== ÉCRITURE =====================

  createTicket(fields: Record<string, unknown>): Promise<Array<{ id: number }>> {
    return this.client.addItem("Ticket", [fields]);
  }

  updateTicket(id: number, fields: Record<string, unknown>): Promise<{ id: number }> {
    return this.client.updateItem("Ticket", id, fields);
  }

  addFollowup(ticketId: number, content: string, isPrivate = false): Promise<Array<{ id: number }>> {
    // Le suivi est un sous-élément ITILFollowup du ticket.
    const payload = { content, is_private: isPrivate, items_id: ticketId, itemtype: "Ticket" };
    return this.client.addItem("ITILFollowup", [payload]);
  }

  addTask(ticketId: number, fields: Record<string, unknown>): Promise<Array<{ id: number }>> {
    return this.client.addItem("TicketTask", [{ ...fields, tickets_id: ticketId }]);
  }

  addSolution(ticketId: number, content: string, status = 5): Promise<Array<{ id: number }>> {
    return this.client.addItem("ITILSolution", [
      { content, items_id: ticketId, itemtype: "Ticket", status },
    ]);
  }

  /** Assigne un ou des techniciens/groupe à un ticket via Ticket_User. */
  assignTicketUsers(ticketId: number, userIds: number[], type: TicketUserType): Promise<Array<{ id: number }>> {
    const items = userIds.map((users_id) => ({
      tickets_id: ticketId,
      users_id,
      type,
      use_notification: 1,
    }));
    return this.client.addItem("Ticket_User", items);
  }

  assignTicketGroups(ticketId: number, groupIds: number[], type: TicketUserType): Promise<Array<{ id: number }>> {
    const items = groupIds.map((groups_id) => ({
      tickets_id: ticketId,
      groups_id,
      type,
      use_notification: 1,
    }));
    return this.client.addItem("Group_Ticket", items);
  }

  // ===================== INFO POSTE (asset enrichi) =====================

  /**
   * Fiche complète d'un poste : ordinateur trouvé par une valeur unique
   * (serial, numéro d'inventaire ou nom), son utilisateur, ses périphériques
   * liés (moniteurs, périphériques, imprimantes) et ses consommables.
   *
   * Consommables selon DEUX mécanismes GLPI :
   *  1) attribution native : unité Consumable avec itemtype=Computer,
   *     items_id=<id> (ou attribuée à l'utilisateur du poste) ;
   *  2) rattachement TEXTUEL : les lots de consommables (ConsumableItem)
   *     référencent le serial du poste dans leur champ Commentaires
   *     (search option 122) — pratique répandue sur le terrain.
   */
  async getAssetInfo(query: string): Promise<Record<string, unknown>> {
    const q = query.trim();
    if (!q) throw new Error("Valeur de recherche vide.");

    // 1) Trouver l'ordinateur : on balaie les champs usuels porteurs de
    //    l'identifiant (name, serial, otherserial, et champs dérivés selon
    //    la version : sur certaines instances, le serial est exposé sous un
    //    autre id). Stratégie : chercher via /search/AllAssets une fois (nom,
    //    serial, inventaire selon la config), puis Computer en secours.
    let computer: Record<string, unknown> | null = null;
    let matchedField: string | null = null;

    const trySearch = async (itemtype: string, fields: number[]): Promise<Array<Record<string, unknown>>> => {
      for (const field of fields) {
        try {
          const rows = await this.client.search(
            itemtype,
            [{ field, searchtype: "contains", value: q }],
            { range: "0-9" },
          );
          if (rows.length > 0) return rows;
        } catch {
          /* champ inexistant selon la version : on continue */
        }
      }
      return [];
    };

    const candidates = await trySearch("AllAssets", [1, 2, 3, 4, 5, 6, 7]);
    const row = candidates.find((r) => r["itemtype"] === "Computer") ?? candidates[0];
    if (row) {
      // AllAssets ne donne pas le champ 40 ; on récupère le computer complet.
      const id = Number(row["id"]);
      const itemType = String(row["itemtype"] ?? "Computer");
      if (itemType === "Computer") {
        computer = await this.getComputer(id);
        matchedField = "Allassets";
      } else {
        // trouvé un autre type d'actif : on cherche l'ordinateur par le même nom.
        const comps = await trySearch("Computer", [1, 2, 3, 4, 5]);
        const c = comps[0];
        if (c) {
          computer = await this.getComputer(Number(c["id"]));
          matchedField = "Computer";
        }
      }
    }
    if (!computer) {
      // dernier recours : Computer direct sur les champs usuels
      const comps = await trySearch("Computer", [1, 2, 3, 4, 5, 40, 47]);
      const c = comps[0];
      if (c) {
        computer = await this.getComputer(Number(c["id"]));
        matchedField = "Computer";
      }
    }
    if (!computer) {
      return { found: false, query: q };
    }
    const cid = Number(computer["id"]);

    // 2) Utilisateur associé.
    let user: Record<string, unknown> | null = null;
    const uid = Number(computer["users_id"]);
    if (Number.isFinite(uid) && uid > 0) {
      try {
        user = await this.getUser(uid);
      } catch {
        /* best effort */
      }
    }

    // 3) Périphériques liés : via la table de jointure Computer_Item
    //    (computers_id/itemtype/items_id). NB : sur GLPI 11 le sub-endpoint
    //    ignore l'id et renvoie toute la table — on filtre computers_id côté
    //    client, puis on résout chaque objet lié.
    const linked: Record<string, unknown[]> = { monitor: [], peripheral: [], printer: [] };
    try {
      const links = await this.client.getSubItems("Computer", cid, "Computer_Item");
      const active = links.filter(
        (l) => Number(l["computers_id"]) === cid && Number(l["is_deleted"] ?? 0) === 0,
      );
      for (const l of active) {
        const itemType = String(l["itemtype"] ?? "");
        const itemId = Number(l["items_id"]);
        if (!itemType || !Number.isFinite(itemId)) continue;
        const bucket =
          itemType === "Monitor" ? "monitor"
          : itemType === "Printer" ? "printer"
          : itemType === "Peripheral" ? "peripheral"
          : null;
        if (!bucket) continue;
        try {
          const obj = await this.client.getItem(itemType, itemId);
          (linked[bucket] as Array<Record<string, unknown>>).push({
            id: itemId,
            name: obj["name"],
            serial: obj["serial"],
          });
        } catch {
          /* objet lié inaccessible : on l'ignore */
        }
      }
    } catch {
      /* Computer_Item inaccessible : listes vides */
    }

    // 4a) Consommables attribués NATIVEMENT à ce computer (items_id + itemtype=Computer).
    const consumables: Array<Record<string, unknown>> = [];
    const seen = new Set<number>();
    try {
      // il faut filtrer sur items_id ET itemtype : on cherche l'id de l'option itemtype
      const optItemType = await this.fields.resolveFieldId("Consumable", "itemtype").catch(() => null);
      const optItems = await this.fields.resolveFieldId("Consumable", "items_id");
      if (optItems) {
        const criteria: Array<{ field: number; searchtype: string; value: string; link?: "AND" }> = [
          { field: optItems, searchtype: "equals", value: String(cid) },
        ];
        if (optItemType) criteria.push({ field: optItemType, searchtype: "equals", value: "Computer", link: "AND" });
        const rows = await this.client.search("Consumable", criteria, { forcedisplay: [1, 2, 3, 4], range: "0-49" });
        for (const r of rows) consumables.push({ ...r, via: "computer" });
        rows.forEach((r) => seen.add(Number(r["id"])));
      }
    } catch {
      /* best effort */
    }
    // et à l'utilisateur du poste (les consommables GLPI sont souvent affectés à des users).
    if (uid > 0) {
      try {
        const criteria: Array<{ field: number; searchtype: string; value: string; link?: "AND" }> = [
          { field: 6, searchtype: "equals", value: String(uid) }, // 6 = items_id (User)
        ];
        const optItemType2 = await this.fields.resolveFieldId("Consumable", "itemtype").catch(() => null);
        if (optItemType2) criteria.push({ field: optItemType2, searchtype: "equals", value: "User", link: "AND" });
        const rows = await this.client.search("Consumable", criteria, { forcedisplay: [1, 2, 3], range: "0-49" });
        for (const r of rows) {
          const rid = Number(r["id"]);
          if (!seen.has(rid)) {
            consumables.push({ ...r, via: "user" });
            seen.add(rid);
          }
        }
      } catch {
        /* best effort */
      }
    }

    // 4b) Consommables rattachés PAR COMMENTAIRE (serial mentionné dans les
    //     commentaires financiers/administratifs d'un lot ConsumableItem).
    try {
      const commentField = await this.fields.resolveFieldId("ConsumableItem", "comment");
      if (commentField) {
        const rows = await this.client.search(
          "ConsumableItem",
          [{ field: commentField, searchtype: "contains", value: q }],
          { forcedisplay: [1, 2], range: "0-49" },
        );
        for (const r of rows) {
          const lotId = Number(r["id"] ?? r["2"]);
          // détails du lot : nom, référence, stock restant
          let lot: Record<string, unknown> = {};
          try {
            lot = await this.client.getItem("ConsumableItem", lotId);
          } catch {
            /* best effort */
          }
          consumables.push({
            via: "comment",
            lot_id: lotId || null,
            lot_name: lot["name"] ?? r["1"],
            ref: lot["ref"] ?? null,
            manufacturer: lot["manufacturers_id"] ?? null,
            comment_excerpt: lot["comment"] ?? r["122"] ?? null,
            type_id: lot["consumableitemtypes_id"] ?? null,
          });
        }
      }
    } catch {
      /* best effort */
    }

    return this.enrich({
      found: true,
      query: q,
      matched_field: matchedField,
      computer: {
        id: cid,
        name: computer["name"],
        serial: computer["serial"],
        otherserial: computer["otherserial"],
        type: computer["computertypes_id"],
        manufacturer: computer["manufacturers_id"],
        state: computer["states_id"],
        location: computer["locations_id"],
        user: user
          ? { id: user["id"], login: user["name"], realname: user["realname"], firstname: user["firstname"] }
          : null,
      },
      linked,
      consumables,
    });
  }

  // ===================== CONSOMMABLES D'UN UTILISATEUR =====================

  /**
   * Consommables DONNÉS à un utilisateur, par l'attribution NATIVE de GLPI
   * (« Donné à » = `Consumable.items_id` + `Consumable.itemtype`).
   *
   * Aucune dépendance aux commentaires des informations financières et
   * administratives d'un lot : le seul lien lu est celui que GLPI pose lui-même
   * au moment de la remise. Deux provenances sont couvertes :
   *   1) unités remises à l'utilisateur (`itemtype = User`) ;
   *   2) unités remises aux postes qui lui sont affectés (`itemtype = Computer`),
   *      via le champ « Utilisateur » de Computer.
   *
   * Le filtre de recherche GLPI porte sur `items_id` seul (GLPI 10 n'expose
   * aucune option `itemtype` pour Consumable) : l'`itemtype` réel de chaque
   * unité est donc relu sur la fiche (`/Consumable/{id}`) et sert de garde,
   * sinon un poste portant le même identifiant que l'utilisateur serait
   * confondu avec lui.
   */
  async getUserConsumables(
    userId: number,
    opts: { includeDevices?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const uid = Number(userId);
    if (!Number.isInteger(uid) || uid <= 0) {
      throw new Error("Identifiant utilisateur GLPI invalide.");
    }

    const user = await this.getUser(uid);
    const givenField = await this.fields.resolveFieldId("Consumable", "items_id");
    if (givenField === null) {
      throw new Error("Champ « Donné à » (items_id) introuvable sur Consumable.");
    }

    const units: Array<Record<string, unknown>> = [];

    // 1) Unités données directement à l'utilisateur.
    const directRows = await this.client.search(
      "Consumable",
      [{ field: givenField, searchtype: "equals", value: String(uid) }],
      { range: "0-199" },
    );
    for (const row of directRows) {
      const unit = await this.describeConsumableUnit(row, "user");
      if (unit["itemtype"] === undefined || unit["itemtype"] === "User") units.push(unit);
    }

    // 2) Unités données aux postes de l'utilisateur.
    const devices: Array<Record<string, unknown>> = [];
    if (opts.includeDevices !== false) {
      try {
        const userField = await this.fields.resolveByLabel("Computer", "Utilisateur");
        const computers = await this.client.search(
          "Computer",
          [{ field: userField, searchtype: "equals", value: String(uid) }],
          { range: "0-49" },
        );
        for (const c of computers) {
          const cid = Number(c["2"] ?? c["id"]);
          if (!Number.isInteger(cid) || cid <= 0) continue;
          let device: Record<string, unknown> = { id: cid, name: c["1"] ?? c["name"] ?? null };
          try {
            const full = await this.client.getItem("Computer", cid);
            device = {
              id: cid,
              name: full["name"] ?? device["name"],
              serial: full["serial"] ?? null,
              otherserial: full["otherserial"] ?? null,
            };
          } catch {
            /* poste non accessible : on garde l'entrée de recherche */
          }
          devices.push(device);
          const rows = await this.client.search(
            "Consumable",
            [{ field: givenField, searchtype: "equals", value: String(cid) }],
            { range: "0-199" },
          );
          for (const row of rows) {
            const unit = await this.describeConsumableUnit(row, "device", device);
            // Garde : ne garder que ce qui est réellement donné AU POSTE.
            if (unit["itemtype"] === undefined || unit["itemtype"] === "Computer") units.push(unit);
          }
        }
      } catch {
        /* champ « Utilisateur » absent de cette instance : on garde le direct */
      }
    }

    // Une même unité ne doit apparaître qu'une fois.
    const seen = new Set<number>();
    const consumables = units.filter((u) => {
      const id = Number(u["id"]);
      if (!Number.isInteger(id) || seen.has(id)) return false;
      seen.add(id);
      return true;
    });

    return this.enrich({
      found: consumables.length > 0,
      user: {
        id: uid,
        login: user["name"],
        realname: user["realname"],
        firstname: user["firstname"],
      },
      devices,
      total: consumables.length,
      direct_count: consumables.filter((u) => u["via"] === "user").length,
      device_count: consumables.filter((u) => u["via"] === "device").length,
      consumables,
    });
  }

  /**
   * Décrit une unité de consommable à partir d'une ligne de recherche (clé 2 =
   * id) : itemtype réel, destinataire, dates et modèle (ConsumableItem).
   * Le commentaire administratif du lot n'est volontairement PAS remonté.
   */
  private async describeConsumableUnit(
    row: Record<string, unknown>,
    via: "user" | "device",
    device?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const id = Number(row["2"] ?? row["id"]);
    const out: Record<string, unknown> = { id, via };
    if (device) out["device"] = device;
    if (!Number.isInteger(id) || id <= 0) return out;

    try {
      const full = await this.client.getItem("Consumable", id);
      out["itemtype"] = full["itemtype"];
      out["given_to_id"] = full["items_id"];
      out["given_at"] = full["date_out"] ?? null; // date de remise
      out["stock_in_at"] = full["date_in"] ?? null; // entrée en stock
      const modelId = Number(full["consumableitems_id"]);
      if (Number.isInteger(modelId) && modelId > 0) {
        try {
          const model = await this.client.getItem("ConsumableItem", modelId);
          out["model"] = {
            id: modelId,
            name: model["name"],
            ref: model["ref"],
            consumableitemtypes_id: model["consumableitemtypes_id"],
            manufacturers_id: model["manufacturers_id"],
          };
        } catch {
          out["model"] = { id: modelId };
        }
      }
    } catch {
      /* unité inaccessible : on garde au moins l'identifiant */
    }
    // Repli : la recherche porte déjà le nom du modèle (option « Modèle de consommable »).
    if (out["model"] === undefined && row["8"] !== undefined) out["model_name"] = row["8"];
    return out;
  }

  async getComputer(id: number): Promise<Record<string, unknown>> {
    return this.enrich(await this.client.getItem("Computer", id));
  }

  // ===================== IDENTIFICATION DE L'INSTANCE =====================

  /**
   * Décrit l'instance GLPI à laquelle GLPIA est réellement connecté : cible
   * réseau, version du serveur, mode d'API et d'authentification, puis
   * l'identité de la session (login, profil actif, entité active) et une
   * empreinte de volume (nombre de tickets/utilisateurs/postes/entités).
   *
   * Sert de « où suis-je ? » avant toute écriture : on vérifie ainsi qu'on ne
   * pointe pas la production par erreur — le piège du `.env` de prod documenté
   * dans la skill rend ce contrôle indispensable.
   *
   * Toutes les parties optionnelles sont en best effort : un appel refusé
   * (droits insuffisants) laisse simplement le champ absent, l'outil ne doit
   * jamais échouer parce qu'une sous-information n'est pas lisible.
   */
  async getInstanceInfo(): Promise<Record<string, unknown>> {
    const g = this.cfg.glpi;

    // --- Session : identité, profil actif, entité active ---
    let session: Record<string, unknown> = {};
    let sessionError: string | null = null;
    try {
      const raw = await this.client.getFullSession();
      session = (raw["session"] as Record<string, unknown> | undefined) ?? raw;
    } catch (e) {
      sessionError = e instanceof Error ? e.message : String(e);
    }

    // --- Profils, entités, version et empreinte (si session active) ---
    let profiles: unknown[] = [];
    let entities: unknown[] = [];
    let glpiVersion: string | null = null;
    let appName: string | null = null;
    let tickets: number | null = null;
    let users: number | null = null;
    let computers: number | null = null;
    let entityCount: number | null = null;

    if (!sessionError) {
      try {
        const raw = await this.client.getMyProfiles();
        profiles = (raw["myprofiles"] as unknown[] | undefined) ?? [];
      } catch {
        /* best effort */
      }
      try {
        const raw = await this.client.getMyEntities();
        entities = (raw["myentities"] as unknown[] | undefined) ?? [];
      } catch {
        /* best effort */
      }

      // Deux sources, dans l'ordre : getGlpiConfig (lisible même sans droits sur
      // l'itemtype Config) puis l'itemtype Config en repli.
      try {
        const cfg = await this.client.getGlpiConfig();
        const glpi = (cfg["cfg_glpi"] as Record<string, unknown> | undefined) ?? {};
        appName = typeof glpi["app_name"] === "string" ? glpi["app_name"] : null;
        const v = glpi["version"];
        if (v !== undefined && v !== null) glpiVersion = String(v);
      } catch {
        /* best effort */
      }
      if (glpiVersion === null) {
        try {
          const rows = await this.client.getAllItems("Config");
          const v = rows.find((r) => r["name"] === "version");
          glpiVersion = v ? String(v["value"]) : null;
        } catch {
          /* Config non lisible : la version reste inconnue */
        }
      }

      [tickets, users, computers, entityCount] = await Promise.all([
        this.client.countItems("Ticket"),
        this.client.countItems("User"),
        this.client.countItems("Computer"),
        this.client.countItems("Entity"),
      ]);
    }

    const activeProfile = (session["glpiactiveprofile"] as Record<string, unknown> | undefined) ?? {};
    const sessionActive =
      sessionError === null &&
      session["glpiID"] !== undefined &&
      session["glpiID"] !== null;

    return {
      instance: {
        url: g.url,
        api_prefix: g.apiPrefix,
        api_version: g.version,
        api_v2: g.apiV2,
        auth_mode: g.authMode,
        verify_tls: g.verifyTls,
        read_only: this.cfg.writes.readOnly,
        configured: this.client.configured,
        has_app_token: this.client.hasAppToken,
        has_user_token: this.client.hasUserToken,
        glpi_version: glpiVersion,
        app_name: appName,
      },
      session: {
        active: sessionActive,
        error: sessionError,
        user_id: session["glpiID"] ?? null,
        login: session["glpiname"] ?? null,
        realname: session["glpirealname"] ?? null,
        firstname: session["glpifirstname"] ?? null,
        auth_type: session["glpiauthtype"] ?? null, // 1=base locale, 3=LDAP
        default_entity: session["glpidefault_entity"] ?? null,
        active_profile: {
          id: activeProfile["id"] ?? null,
          name: activeProfile["name"] ?? null,
          interface: activeProfile["interface"] ?? null,
        },
        active_entities: session["glpiactiveentities"] ?? [],
        server_time: session["glpi_currenttime"] ?? null,
        profiles,
        entities,
      },
      fingerprint: {
        tickets,
        users,
        computers,
        entities: entityCount,
      },
    };
  }

  // ===================== HELPEURS DE LIBELLÉS =====================

  statusLabel(v: unknown): string {
    return TICKET_STATUS_LABELS[Number(v)] ?? String(v ?? "—");
  }
  priorityLabel(v: unknown): string {
    return PRIORITY_LABELS[Number(v)] ?? String(v ?? "—");
  }
  urgencyLabel(v: unknown): string {
    return PRIORITY_LABELS[Number(v)] ?? String(v ?? "—");
  }
  impactLabel(v: unknown): string {
    return IMPACT_LABELS[Number(v)] ?? String(v ?? "—");
  }
  typeLabel(v: unknown): string {
    return TICKET_TYPE_LABELS[Number(v)] ?? String(v ?? "—");
  }
}
