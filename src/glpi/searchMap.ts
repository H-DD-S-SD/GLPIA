import type { GlpiClient } from "./client.js";
import { fieldToItemtype } from "./resolve.js";

interface SearchOption {
  id?: number;
  name?: string;
  field?: string;
  uid?: string;
  /**
   * Clé étrangère réelle de l'option. Pour une liste déroulante, GLPI met la
   * colonne d'AFFICHAGE dans `field` (`name`, `completename`…) et l'identifiant
   * dans `linkfield` (`users_id`, `itilcategories_id`, `entities_id`…).
   */
  linkfield?: string;
}

/** Normalise : minuscules + sans accents ni espaces/soulignés/tirets. */
export function norm(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[_\s-]/g, "");
}

interface OptionIndex {
  byId: Map<number, SearchOption & { id: number }>;
  byField: Map<string, number>;
  byLabel: Map<string, number>;
  options: Array<SearchOption & { id: number }>;
}

/**
 * Résout les noms de champs/« libellés » lisibles ("status", "priorité",
 * "Catégorie"…) vers les identifiants numériques attendus par le moteur de
 * recherche GLPI, en interrogeant `/listSearchOptions/{itemtype}` (source
 * autoritaire, mise en cache par itemtype).
 *
 * Les numéros de champs varient selon la version GLPI : on ne les durcit
 * jamais. Deux résolutions :
 *  - par champ exact (field/uid) : name, status, priority, urgency, ...
 *  - par libellé (insensible accents/casse) : Catégorie, Demandeur,
 *    Technicien, Groupe de techniciens, ... (champs ambigus ou dérivés).
 */
export class SearchFieldMapper {
  private cache = new Map<string, Promise<OptionIndex>>();

  constructor(private client: GlpiClient) {}

  private loadIndex(itemtype: string): Promise<OptionIndex> {
    return this.client.listSearchOptions(itemtype).then((raw) => {
      const byId = new Map<number, SearchOption & { id: number }>();
      const byField = new Map<string, number>();
      const byLabel = new Map<string, number>();
      const options: Array<SearchOption & { id: number }> = [];
      for (const [idStr, opt] of Object.entries(raw)) {
        const id = opt.id ?? Number(idStr);
        if (!Number.isFinite(id)) continue;
        options.push({ ...opt, id });
        if (!byId.has(id)) byId.set(id, { ...opt, id });
        // Premier gagnant, comme pour byLabel ci-dessous. GLPI liste d'abord
        // les colonnes de l'item lui-même, puis celles des tables jointes :
        // en « dernier gagnant », `status` se résolvait sur le statut du
        // PROBLÈME lié (202) au lieu du statut du ticket (12), `name` sur le
        // nom d'une tâche de projet, `id` sur un compteur de documents... Les
        // filtres partaient alors sur une colonne vide et la recherche rendait
        // 0 ligne SANS erreur.
        const addField = (key: string): void => {
          const k = norm(key);
          if (!byField.has(k)) byField.set(k, id);
        };
        if (opt.field) addField(opt.field);
        if (opt.uid) addField(opt.uid);
        // id numérique direct aussi résoluble ("12" -> 12)
        addField(idStr);
        if (opt.name) {
          const k = norm(opt.name);
          if (!byLabel.has(k)) byLabel.set(k, id); // premier gagnant
        }
      }
      return { byId, byField, byLabel, options };
    });
  }

  private loader(itemtype: string): Promise<OptionIndex> {
    if (!this.cache.has(itemtype)) {
      this.cache.set(
        itemtype,
        this.loadIndex(itemtype).catch((e) => {
          this.cache.delete(itemtype);
          throw e;
        }),
      );
    }
    return this.cache.get(itemtype)!;
  }

  /**
   * Résout un identifiant numérique de champ de recherche ; retourne null si
   * introuvable (l'appelant décide : erreur ou fallback).
   * Accepte : un id numérique, un nom de champ exact ("status"), un uid
   * ("Ticket.status"), un id textuel ("12"), ou un libellé ("Statut").
   * La résolution par champ exact prime, puis par libellé.
   */
  async resolveFieldId(itemtype: string, name: string | number): Promise<number | null> {
    if (typeof name === "number") return name;
    const trimmed = String(name).trim();
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
    const idx = await this.loader(itemtype);
    const key = norm(trimmed);
    return idx.byField.get(key) ?? idx.byLabel.get(key) ?? null;
  }

  /** Résout par LIBELLÉ affiché uniquement (champs ambigus). Échoue si absent. */
  async resolveByLabel(itemtype: string, label: string): Promise<number> {
    const idx = await this.loader(itemtype);
    const key = norm(label);
    const v = idx.byLabel.get(key) ?? idx.byField.get(key);
    if (v === undefined) {
      throw new Error(`Aucune option de recherche "${label}" pour ${itemtype}.`);
    }
    return v;
  }

  async resolveForcedDisplay(itemtype: string, fields: Array<string | number>): Promise<number[]> {
    const out: number[] = [];
    for (const f of fields) {
      const id = await this.resolveFieldId(itemtype, f);
      if (id !== null) out.push(id);
    }
    return out;
  }

  /**
   * Nom de champ GLPI portant l'identifiant d'une option de recherche, ou null.
   * Sert à donner un sens aux colonnes numériques des réponses `search/*`
   * (`{"4": 1534}` → `users_id`, puis libellé du demandeur).
   *
   * Pour une liste déroulante, GLPI expose la colonne d'AFFICHAGE dans `field`
   * (`name`, `completename`) et la clé étrangère dans `linkfield`
   * (`users_id`, `itilcategories_id`, `entities_id`) : c'est cette dernière qui
   * porte l'identifiant résoluble, donc on la préfère dès qu'elle correspond à
   * un itemtype connu. Sans correspondance, on retombe sur le champ d'affichage
   * (comportement d'origine) — les colonnes non identifiantes restent intactes.
   */
  async fieldNameById(itemtype: string, id: number): Promise<string | null> {
    const idx = await this.loader(itemtype);
    const opt = idx.byId.get(id);
    if (!opt) return null;
    for (const cand of [opt.linkfield, opt.uid, opt.field]) {
      if (cand && fieldToItemtype(cand)) return cand;
    }
    return opt.field ?? opt.uid ?? opt.name ?? null;
  }

  invalidate(itemtype?: string): void {
    if (itemtype) this.cache.delete(itemtype);
    else this.cache.clear();
  }
}

/**
 * Alias sémantiques Tickets. Les valeurs sont résolues par resolveFieldId
 * (champ exact, id numérique, ou libellé insensible aux accents).
 */
export const TICKET_FIELD_ALIASES: Record<string, string> = {
  name: "name",
  title: "name",
  status: "status",
  state: "status",
  priority: "priority",
  urgency: "urgency",
  impact: "impact",
  type: "type",
  date: "date",
  date_mod: "date_mod",
  content: "content",
  // champs ambigus/dérivés -> résolus par libellé (insensible accents)
  category: "Catégorie",
  itilcategories_id: "Catégorie",
  requester: "Demandeur",
  requesters: "Demandeur",
  users_id_recipient: "Demandeur",
  assignee: "Technicien",
  assignees: "Technicien",
  technician: "Technicien",
  users_id_assign: "Technicien",
  assign_group: "Groupe de techniciens",
  technician_group: "Groupe de techniciens",
  groups_id_assign: "Groupe de techniciens",
  entity: "Entité",
  entities_id: "Entité",
};
