import type { GlpiService } from "../service/service.js";
import type { TicketRef } from "../glpi/types.js";
import { TicketUserType } from "../glpi/types.js";

export interface ChangeLine {
  field: string;
  from: string;
  to: string;
}

/**
 * Rend un libellé lisible pour une valeur de champ (ex. `itilcategories_id: 7`
 * → « Application(s) constructeur > DBS »). Retourne null si le champ/valeur
 * n'est pas résolvable : l'appelant garde alors la valeur brute.
 */
export type ValueLabeler = (field: string, value: unknown) => string | null;

/** Rend un libellé pour un ou plusieurs identifiants d'utilisateur/groupe. */
export type AssignmentLabeler = (
  itemtype: "User" | "Group",
  ids: number[] | number | null | undefined,
) => string;

/**
 * Construit la description lisible (ancien → nouveau) d'une modification de
 * ticket, destinée à la boîte de confirmation. Ne requiert aucun appel GLPI
 * autre que la lecture du ticket courant (pour l'« avant »).
 */
export async function describeTicketChange(
  service: GlpiService,
  current: TicketRef,
  updates: Record<string, unknown>,
  valueLabel?: ValueLabeler,
): Promise<{ lines: ChangeLine[]; summary: string }> {
  const lines: ChangeLine[] = [];
  /** Valeur affichée : libellé résolu si disponible, sinon valeur brute. */
  const show = (field: string, value: unknown): string => {
    if (value === undefined || value === null) return "—";
    return valueLabel?.(field, value) ?? String(value);
  };

  if ("status" in updates) {
    lines.push({
      field: "Statut",
      from: service.statusLabel(current.status),
      to: service.statusLabel(updates.status),
    });
  }
  if ("priority" in updates) {
    lines.push({
      field: "Priorité",
      from: service.priorityLabel(current.priority),
      to: service.priorityLabel(updates.priority),
    });
  }
  if ("urgency" in updates) {
    lines.push({
      field: "Urgence",
      from: service.urgencyLabel(current.urgency),
      to: service.urgencyLabel(updates.urgency),
    });
  }
  if ("impact" in updates) {
    lines.push({
      field: "Impact",
      from: service.impactLabel(current.impact),
      to: service.impactLabel(updates.impact),
    });
  }
  if ("type" in updates) {
    lines.push({
      field: "Type",
      from: service.typeLabel(current.type),
      to: service.typeLabel(updates.type),
    });
  }
  if ("name" in updates) {
    lines.push({ field: "Titre", from: String(current.name ?? "—"), to: String(updates.name) });
  }
  if ("content" in updates) {
    lines.push({ field: "Description", from: "—", to: String(updates.content).slice(0, 120) });
  }
  if ("itilcategories_id" in updates) {
    lines.push({
      field: "Catégorie",
      from: show("itilcategories_id", current.itilcategories_id),
      to: show("itilcategories_id", updates.itilcategories_id),
    });
  }
  for (const k of Object.keys(updates)) {
    if (!["status", "priority", "urgency", "impact", "type", "name", "content", "itilcategories_id"].includes(k)) {
      lines.push({
        field: k,
        from: show(k, current[k]),
        to: show(k, updates[k]),
      });
    }
  }

  const summary = `Modifier le ticket #${current.id}${current.name ? ` — ${current.name}` : ""}`;
  return { lines, summary };
}

/** Libellé par défaut : identifiants bruts (comportement historique). */
const rawAssignmentLabel: AssignmentLabeler = (_itemtype, ids) =>
  Array.isArray(ids) ? ids.join(", ") : ids === null || ids === undefined ? "Aucun" : String(ids);

/** Décrit une assignation : liste d'utilisateurs ou de groupes. */
export function describeAssignment(
  current: TicketRef,
  body: { users_id?: number[]; groups_id?: number[]; type?: number },
  label: AssignmentLabeler = rawAssignmentLabel,
): { lines: ChangeLine[]; summary: string } {
  const lines: ChangeLine[] = [];
  const kind = body.type === TicketUserType.REQUESTER ? "demandeur" : "technicien(s)";
  if (body.users_id?.length) {
    lines.push({
      field: `Nouveau(x) ${kind}`,
      from: label("User", (current.users_id_assign ?? current.users_id_recipient) as number | null | undefined),
      to: label("User", body.users_id),
    });
  }
  if (body.groups_id?.length) {
    lines.push({ field: "Groupe(s)", from: "—", to: label("Group", body.groups_id) });
  }
  return { lines, summary: `Modifier l'assignation du ticket #${current.id}` };
}

/** Décrit l'ajout d'un suivi. */
export function describeFollowup(current: TicketRef, content: string, isPrivate: boolean): ChangeLine[] {
  return [
    { field: "Ticket", from: "", to: `#${current.id} — ${current.name ?? ""}` },
    { field: "Type", from: "", to: isPrivate ? "Ajout d'une note privée" : "Ajout d'un suivi" },
    {
      field: "Visibilité",
      from: "",
      to: isPrivate ? "privée — invisible du demandeur dans la timeline" : "publique — visible du demandeur",
    },
    { field: "Message", from: "", to: `"${content}"` },
  ];
}

/** Décrit l'ajout d'une solution. */
export function describeSolution(current: TicketRef, content: string, status: number, service: GlpiService): ChangeLine[] {
  return [
    { field: "Ticket", from: "", to: `#${current.id} — ${current.name ?? ""}` },
    { field: "Type", from: "", to: "Ajout d'une solution" },
    { field: "Statut après solution", from: service.statusLabel(current.status), to: service.statusLabel(status) },
    { field: "Solution", from: "", to: `"${content}"` },
  ];
}

/** Formate les lignes en texte lisible pour la confirmation. */
export function formatLines(lines: ChangeLine[]): string {
  if (lines.length === 0) return "Aucun changement détecté.";
  const w = Math.max(...lines.map((l) => l.field.length));
  return lines
    .map((l) => {
      const lhs = `${l.field.padEnd(w)}`;
      if (!l.from) return `${lhs} : ${l.to}`;
      return `${lhs} : ${l.from} → ${l.to}`;
    })
    .join("\n");
}
