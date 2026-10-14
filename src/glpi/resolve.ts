import type { GlpiClient } from "./client.js";

/**
 * Résolution des identifiants numériques GLPI en libellés lisibles.
 *
 * Principe : on ne RETIRE jamais un identifiant de la réponse — on ajoute un
 * champ frère suffixé `_name` à côté de lui (`users_id_recipient: 123` +
 * `users_id_recipient_name: "rdupont (Robin DUPONT)"`). L'agent conserve donc
 * toute l'information brute (IDs, champs techniques) tout en lisant le
 * contexte humain (qui est demandeur, quel groupe, quelle catégorie...).
 *
 * Les appels GLPI sont dédupliqués par un cache mémoire (clé itemtype:id) afin
 * qu'un ticket citant dix fois le même auteur ne produise qu'une seule requête.
 */

/** Durée de vie d'une entrée de cache. */
const DEFAULT_TTL_MS = 10 * 60 * 1000;

/** Nombre maximal d'entrées ; au-delà, le cache est vidé (borné en mémoire). */
const MAX_CACHE_ENTRIES = 5000;

/** Profondeur maximale de parcours d'un objet. */
const MAX_DEPTH = 8;

/**
 * Table « champ porteur d'un *_id » → itemtype GLPI, appliquée sur le NOM du
 * champ. L'ordre compte : la première correspondance gagne.
 *
 * Volontairement absents : `items_id` et les champs de rattachement
 * polymorphes (`documents_id`, `tickets_id`, ...) — leur cible dépend du champ
 * `itemtype` voisin et ne peut pas être devinée sans risque d'appel inutile.
 */
const ID_FIELD_ITEMTYPE: Array<{ re: RegExp; itemtype: string }> = [
  { re: /^users?_id/, itemtype: "User" },
  { re: /^(author|editor|requester|observer|technician|validator|assign)_id$/, itemtype: "User" },
  { re: /^recipient$/, itemtype: "User" },
  // Profil par défaut, titre et catégorie d'un utilisateur (fiche User).
  // Sans ces entrées les identifiants restent nus (`profiles_id: 1`) alors que
  // GLPI expose un libellé lisible (« Super-Admin », « Technicien »...).
  { re: /^profiles_id$/, itemtype: "Profile" },
  { re: /^usertitles_id$/, itemtype: "UserTitle" },
  { re: /^usercategories_id$/, itemtype: "UserCategory" },
  { re: /^groups?_id/, itemtype: "Group" },
  { re: /^entities_id$/, itemtype: "Entity" },
  { re: /^itilcategories_id$/, itemtype: "ITILCategory" },
  { re: /^requesttypes_id$/, itemtype: "RequestType" },
  { re: /^solutiontypes_id$/, itemtype: "SolutionType" },
  { re: /^taskcategories_id$/, itemtype: "TaskCategory" },
  { re: /^locations_id$/, itemtype: "Location" },
  { re: /^states_id$/, itemtype: "State" },
  { re: /^manufacturers_id$/, itemtype: "Manufacturer" },
  { re: /^computertypes_id$/, itemtype: "ComputerType" },
  { re: /^monitortypes_id$/, itemtype: "MonitorType" },
  { re: /^peripheraltypes_id$/, itemtype: "PeripheralType" },
  { re: /^printertypes_id$/, itemtype: "PrinterType" },
  { re: /^networkequipmenttypes_id$/, itemtype: "NetworkEquipmentType" },
  { re: /^phonetypes_id$/, itemtype: "PhoneType" },
  { re: /^consumableitemtypes_id$/, itemtype: "ConsumableItemType" },
];

/**
 * Détermine l'itemtype GLPI associé à un nom de champ, ou null.
 * Tolère les formes préfixées par la table ou entourées de backquotes
 * (`glpi_tickets`.`users_id_recipient`) rencontrées dans `listSearchOptions`.
 */
export function fieldToItemtype(field: string): string | null {
  const bare = field.replace(/`/g, "").trim().split(".").pop() ?? "";
  if (!bare) return null;
  for (const { re, itemtype } of ID_FIELD_ITEMTYPE) {
    if (re.test(bare)) return itemtype;
  }
  return null;
}

/** Construit le libellé d'un objet GLPI résolu. */
export function formatLabel(itemtype: string, item: Record<string, unknown>, id: number): string {
  const s = (v: unknown): string => (v === undefined || v === null ? "" : String(v).trim());
  if (itemtype === "User") {
    // name = login (identifiant, utile pour retrouver le compte LDAP / le mail)
    const login = s(item["name"]);
    const full = [s(item["firstname"]), s(item["realname"])].filter(Boolean).join(" ");
    if (login && full) return `${login} (${full})`;
    return login || full || `#${id}`;
  }
  // Entité et catégorie ITIL exposent un chemin complet plus parlant que le nom seul.
  const name = s(item["completename"]) || s(item["name"]);
  return name || `#${id}`;
}

/** Extrait les identifiants numériques d'une valeur scalaire, chaîne ou liste. */
export function idValues(v: unknown): number[] {
  if (typeof v === "number") return Number.isInteger(v) && v > 0 ? [v] : [];
  if (typeof v === "string" && /^\d+$/.test(v.trim())) return [Number(v.trim())];
  if (Array.isArray(v)) return v.flatMap(idValues);
  return [];
}

/** Résout et met en cache les libellés d'objets GLPI. */
export class NameResolver {
  private cache = new Map<string, { at: number; p: Promise<string | null> }>();

  constructor(
    private readonly client: GlpiClient,
    private readonly ttlMs = DEFAULT_TTL_MS,
  ) {}

  /** Libellé d'un élément, ou null si introuvable/inaccessible (best effort). */
  label(itemtype: string, id: number): Promise<string | null> {
    if (!Number.isInteger(id) || id <= 0) return Promise.resolve(null);
    const key = `${itemtype}:${id}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.p;
    if (this.cache.size >= MAX_CACHE_ENTRIES) this.cache.clear();
    const p = this.client
      .getItem(itemtype, id)
      .then((item) => formatLabel(itemtype, item, id))
      .catch(() => null);
    this.cache.set(key, { at: Date.now(), p });
    return p;
  }

  /** Libellés de plusieurs identifiants (ordre conservé, null si non résolu). */
  labels(itemtype: string, ids: number[]): Promise<Array<string | null>> {
    return Promise.all(ids.map((id) => this.label(itemtype, id)));
  }

  clear(): void {
    this.cache.clear();
  }
}

interface Job {
  obj: Record<string, unknown>;
  key: string;
  itemtype: string;
  ids: number[];
}

function collect(node: unknown, fieldNameOf: ((key: string) => string | null) | null, depth: number, jobs: Job[]): void {
  if (depth > MAX_DEPTH || node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const el of node) collect(el, fieldNameOf, depth + 1, jobs);
    return;
  }
  const obj = node as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (k.endsWith("_name")) continue;
    const v = obj[k];
    const field = fieldNameOf ? (fieldNameOf(k) ?? k) : k;
    const itemtype = fieldToItemtype(field);
    if (itemtype) {
      const ids = idValues(v);
      if (ids.length > 0) {
        jobs.push({ obj, key: k, itemtype, ids });
        continue;
      }
    }
    if (v !== null && typeof v === "object") collect(v, fieldNameOf, depth + 1, jobs);
  }
}

/**
 * Enrichit EN PLACE tout objet (ou tableau d'objets) GLPI : chaque champ porteur
 * d'un identifiant résoluble reçoit un champ frère `<champ>_name`.
 *
 * @param fieldNameOf utilisé pour les réponses de RECHERCHE, dont les colonnes
 *   sont indexées par l'id numérique de l'option de recherche (`"4"`, `"5"`…) :
 *   le callback rend le nom de champ GLPI correspondant. null si les clés sont
 *   déjà des noms de champs.
 */
export async function enrichInPlace(
  resolver: NameResolver,
  root: unknown,
  fieldNameOf: ((key: string) => string | null) | null = null,
): Promise<void> {
  const jobs: Job[] = [];
  collect(root, fieldNameOf, 0, jobs);
  if (jobs.length === 0) return;
  const resolved = await Promise.all(
    jobs.map(async (j) => {
      const labels = await resolver.labels(j.itemtype, j.ids);
      const parts = j.ids.map((id, i) => labels[i] ?? `#${id}`);
      // Aucun libellé obtenu : on n'ajoute rien, l'identifiant brut suffit.
      if (parts.every((p) => p.startsWith("#"))) return null;
      return parts.join(" ; ");
    }),
  );
  jobs.forEach((j, i) => {
    const value = resolved[i];
    if (value && j.obj[`${j.key}_name`] === undefined) j.obj[`${j.key}_name`] = value;
  });
}
