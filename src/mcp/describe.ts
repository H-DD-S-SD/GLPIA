import type { GlpiService } from "../service/service.js";
import type { TicketRef } from "../glpi/types.js";
import { TicketUserType } from "../glpi/types.js";

export interface ChangeLine {
  field: string;
  from: string;
  to: string;
}

/**
 * Construit la description lisible (ancien → nouveau) d'une modification de
 * ticket, destinée à la boîte de confirmation. Ne requiert aucun appel GLPI
 * autre que la lecture du ticket courant (pour l'« avant »).
 */
export async function describeTicketChange(
  service: GlpiService,
  current: TicketRef,
  updates: Record<string, unknown>,
): Promise<{ lines: ChangeLine[]; summary: string }> {
  const lines: ChangeLine[] = [];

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
  for (const k of Object.keys(updates)) {
    if (!["status", "priority", "urgency", "impact", "type", "name", "content"].includes(k)) {
      lines.push({
        field: k,
        from: current[k] === undefined || current[k] === null ? "—" : String(current[k]),
        to: updates[k] === undefined || updates[k] === null ? "—" : String(updates[k]),
      });
    }
  }

  const summary = `Modifier le ticket #${current.id}${current.name ? ` — ${current.name}` : ""}`;
  return { lines, summary };
}

/** Décrit une assignation : liste d'utilisateurs ou de groupes. */
export function describeAssignment(
  current: TicketRef,
  body: { users_id?: number[]; groups_id?: number[]; type?: number },
): { lines: ChangeLine[]; summary: string } {
  const lines: ChangeLine[] = [];
  const kind = body.type === TicketUserType.REQUESTER ? "demandeur" : "technicien(s)";
  if (body.users_id?.length) {
    lines.push({ field: `Nouveau(x) ${kind}`, from: `${current.users_id_assign ?? current.users_id_recipient ?? "Aucun"}`, to: body.users_id.join(", ") });
  }
  if (body.groups_id?.length) {
    lines.push({ field: "Groupe(s)", from: "—", to: body.groups_id.join(", ") });
  }
  return { lines, summary: `Modifier l'assignation du ticket #${current.id}` };
}

/** Décrit l'ajout d'un suivi. */
export function describeFollowup(current: TicketRef, content: string, isPrivate: boolean): ChangeLine[] {
  return [
    { field: "Ticket", from: "", to: `#${current.id} — ${current.name ?? ""}` },
    { field: "Type", from: "", to: "Ajout d'un suivi" },
    { field: "Confidentialité", from: "", to: isPrivate ? "privé" : "public" },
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
