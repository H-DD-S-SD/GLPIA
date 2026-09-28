/** Statuts GLPI (Ticket). */
export enum TicketStatus {
  NEW = 1,
  ASSIGNED = 2,
  PROCESSING = 3,
  WAITING = 4,
  SOLVED = 5,
  CLOSED = 6,
}

export const TICKET_STATUS_LABELS: Record<number, string> = {
  1: "Nouveau",
  2: "Affecté",
  3: "En cours",
  4: "En attente",
  5: "Résolu",
  6: "Clos",
};

/** Types de ticket. */
export enum TicketType {
  INCIDENT = 1,
  REQUEST = 2,
}

export const TICKET_TYPE_LABELS: Record<number, string> = {
  1: "Incident",
  2: "Demande",
};

/** Priorités / urgences / impacts intervals 1..6, libellés standards. */
export const PRIORITY_LABELS: Record<number, string> = {
  1: "Très basse",
  2: "Basse",
  3: "Normale",
  4: "Haute",
  5: "Très haute",
  6: "Critique",
};

export const URGENCY_LABELS: Record<number, string> = {
  1: "Très basse",
  2: "Basse",
  3: "Moyenne",
  4: "Haute",
  5: "Très haute",
  6: "Critique",
};

export const IMPACT_LABELS: Record<number, string> = {
  1: "Très faible",
  2: "Faible",
  3: "Moyen",
  4: "Élevé",
  5: "Très élevé",
  6: "Majeur",
};

/** Types de membre dans Ticket_User. */
export enum TicketUserType {
  REQUESTER = 1, // demandeur
  ASSIGNEE = 2, // technicien assigné
  OBSERVER = 3,
}

export interface TimelineItem {
  kind: "followup" | "task" | "solution" | "document" | "validation";
  id: number;
  date: string;
  users_id: number | null;
  users_name?: string | null;
  content?: string | null;
  is_private?: boolean;
  heading?: string;
  [key: string]: unknown;
}

export interface TicketRef {
  id: number;
  name?: string;
  status?: number;
  priority?: number;
  urgency?: number;
  impact?: number;
  itilcategories_id?: number | null;
  type?: number;
  users_id_recipient?: number | null;
  date?: string;
  date_mod?: string;
  [key: string]: unknown;
}

/** Occurrence brute dans l'historique (Log). */
export interface LogEntry {
  id: number;
  date_mod: string;
  itemtype: string;
  items_id: number;
  linked_action?: number;
  user_name?: string;
  field?: string;
  old_value?: string;
  new_value?: string;
  [key: string]: unknown;
}
