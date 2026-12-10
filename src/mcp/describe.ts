import {
  TicketUserType,
  type GlpiService,
  type NamedRef,
  type NormalizedTicket,
} from "@pablo/glpi-api";

export interface ChangeLine {
  field: string;
  from: string;
  to: string;
}

/**
 * Rend un libellé lisible pour une valeur de champ (ex. `itilcategories_id: 7`
 * → « Application(s) constructeur > DBS »).
 */
export type ValueLabeler = (field: string, value: unknown) => string | null;

/** Rend un libellé pour un ou plusieurs identifiants d'utilisateur/groupe. */
export type AssignmentLabeler = (
  itemtype: "User" | "Group",
  ids: number[] | number | null | undefined,
) => string;

function formatRefs(refs: NamedRef[]): string {
  if (!refs.length) return "Aucun";
  return refs.map((r) => (r.id !== null ? `${r.name} (#${r.id})` : r.name)).join(", ");
}

/**
 * Construit la description lisible (ancien → nouveau) d'une modification de
 * ticket, destinée à la confirmation avant exécution.
 */
export async function describeTicketChange(
  service: GlpiService,
  current: NormalizedTicket,
  updates: Record<string, unknown>,
  valueLabel?: ValueLabeler,
): Promise<{ lines: ChangeLine[]; summary: string }> {
  const lines: ChangeLine[] = [];
  const show = (field: string, value: unknown): string => {
    if (value === undefined || value === null) return "—";
    return valueLabel?.(field, value) ?? String(value);
  };

  if ("status" in updates) {
    lines.push({
      field: "Statut",
      from: current.status.label,
      to: service.statusLabel(updates["status"]),
    });
  }
  if ("priority" in updates) {
    lines.push({
      field: "Priorité",
      from: current.priority.label,
      to: service.priorityLabel(updates["priority"]),
    });
  }
  if ("urgency" in updates) {
    lines.push({
      field: "Urgence",
      from: current.urgency.label,
      to: service.urgencyLabel(updates["urgency"]),
    });
  }
  if ("impact" in updates) {
    lines.push({
      field: "Impact",
      from: current.impact.label,
      to: service.impactLabel(updates["impact"]),
    });
  }
  if ("type" in updates) {
    lines.push({
      field: "Type",
      from: current.type.label,
      to: service.typeLabel(updates["type"]),
    });
  }
  if ("name" in updates) {
    lines.push({
      field: "Titre",
      from: current.title || "—",
      to: String(updates["name"]),
    });
  }
  if ("content" in updates) {
    lines.push({
      field: "Description",
      from: current.content ? `${current.content.slice(0, 80)}${current.content.length > 80 ? "…" : ""}` : "—",
      to: String(updates["content"]).slice(0, 120),
    });
  }
  if ("itilcategories_id" in updates) {
    lines.push({
      field: "Catégorie",
      from: current.category ? `${current.category.name} (#${current.category.id})` : "Aucune",
      to: show("itilcategories_id", updates["itilcategories_id"]),
    });
  }
  const known = new Set([
    "status",
    "priority",
    "urgency",
    "impact",
    "type",
    "name",
    "content",
    "itilcategories_id",
  ]);
  for (const k of Object.keys(updates)) {
    if (!known.has(k)) {
      lines.push({
        field: k,
        from: "—",
        to: show(k, updates[k]),
      });
    }
  }

  const summary = `Modifier le ticket #${current.id}${current.title ? ` — ${current.title}` : ""}`;
  return { lines, summary };
}

const rawAssignmentLabel: AssignmentLabeler = (_itemtype, ids) =>
  Array.isArray(ids) ? ids.join(", ") : ids === null || ids === undefined ? "Aucun" : String(ids);

/** Décrit une assignation (demandeur, technicien ou observateur ; utilisateurs et/ou groupes). */
export function describeAssignment(
  current: NormalizedTicket,
  body: { users_id?: number[]; groups_id?: number[]; type?: TicketUserType },
  label: AssignmentLabeler = rawAssignmentLabel,
): { lines: ChangeLine[]; summary: string } {
  const lines: ChangeLine[] = [];
  const roleType = body.type ?? TicketUserType.ASSIGNEE;
  const kind =
    roleType === TicketUserType.REQUESTER
      ? "demandeur(s)"
      : roleType === TicketUserType.OBSERVER
        ? "observateur(s)"
        : "technicien(s)";

  const currentUsers =
    roleType === TicketUserType.REQUESTER
      ? current.requesters
      : roleType === TicketUserType.OBSERVER
        ? current.observers
        : current.assignees;

  const currentGroups =
    roleType === TicketUserType.REQUESTER
      ? current.requester_groups
      : roleType === TicketUserType.OBSERVER
        ? current.observer_groups
        : current.assigned_groups;

  if (body.users_id?.length) {
    lines.push({
      field: `Nouveau(x) ${kind}`,
      from: formatRefs(currentUsers),
      to: label("User", body.users_id),
    });
  }
  if (body.groups_id?.length) {
    lines.push({
      field: `Groupe(s) (${kind})`,
      from: formatRefs(currentGroups),
      to: label("Group", body.groups_id),
    });
  }
  return {
    lines,
    summary: `Modifier l'assignation du ticket #${current.id}${current.title ? ` — ${current.title}` : ""}`,
  };
}

/** Décrit l'ajout d'un suivi. */
export function describeFollowup(
  current: NormalizedTicket,
  content: string,
  isPrivate: boolean,
): ChangeLine[] {
  return [
    { field: "Ticket", from: "", to: `#${current.id} — ${current.title}` },
    { field: "Type", from: "", to: isPrivate ? "Ajout d'une note privée" : "Ajout d'un suivi" },
    {
      field: "Visibilité",
      from: "",
      to: isPrivate
        ? "privée — invisible du demandeur dans la timeline"
        : "publique — visible du demandeur",
    },
    { field: "Message", from: "", to: `"${content}"` },
  ];
}

/** Décrit l'ajout d'une tâche sur un ticket. */
export function describeTask(
  current: NormalizedTicket,
  opts: {
    content: string;
    stateLabel: string;
    isPrivate: boolean;
    actionTimeSec?: number;
    techLabel?: string | null;
    groupLabel?: string | null;
  },
): ChangeLine[] {
  const lines: ChangeLine[] = [
    { field: "Ticket", from: "", to: `#${current.id} — ${current.title}` },
    { field: "Type", from: "", to: opts.isPrivate ? "Tâche privée" : "Tâche publique" },
    { field: "État", from: "", to: opts.stateLabel },
  ];
  if (opts.techLabel) lines.push({ field: "Technicien", from: "", to: opts.techLabel });
  if (opts.groupLabel) lines.push({ field: "Groupe", from: "", to: opts.groupLabel });
  if (opts.actionTimeSec && opts.actionTimeSec > 0) {
    lines.push({ field: "Durée", from: "", to: `${opts.actionTimeSec}s` });
  }
  lines.push({ field: "Contenu", from: "", to: `"${opts.content}"` });
  return lines;
}

/** Décrit l'ajout d'une solution. */
export function describeSolution(
  current: NormalizedTicket,
  content: string,
  opts: { approvalStatus: number; closeTicket?: boolean },
  service: GlpiService,
): ChangeLine[] {
  const targetTicketStatus = opts.closeTicket ? 6 : 5;
  return [
    { field: "Ticket", from: "", to: `#${current.id} — ${current.title}` },
    { field: "Type", from: "", to: "Ajout d'une solution" },
    {
      field: "Statut du ticket",
      from: current.status.label,
      to: service.statusLabel(targetTicketStatus),
    },
    {
      field: "Approbation solution",
      from: "",
      to: service.solutionStatusLabel(opts.approvalStatus),
    },
    { field: "Solution", from: "", to: `"${content}"` },
  ];
}

/** Formate les lignes en texte lisible pour la confirmation. */
export function formatLines(lines: ChangeLine[]): string {
  if (lines.length === 0) return "Aucun changement détecté.";
  const w = Math.max(...lines.map((l) => l.field.length));
  return lines
    .map((l) => {
      const lhs = l.field.padEnd(w);
      if (!l.from) return `${lhs} : ${l.to}`;
      return `${lhs} : ${l.from} → ${l.to}`;
    })
    .join("\n");
}
