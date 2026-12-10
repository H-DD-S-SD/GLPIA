import type { FastMCP } from "fastmcp";
import { z } from "zod";
import type { GlpiService } from "../service/service.js";
import type { ApprovalStore } from "./approval.js";
import type { EventStore } from "../events/store.js";
import type { ResolvedConfig } from "../config.js";
import type { McpAuthSession, SessionScope } from "./scopes.js";
import { TicketUserType, type TicketRef } from "../glpi/types.js";
import { GlpiError } from "../glpi/errors.js";
import {
  describeAssignment,
  describeFollowup,
  describeSolution,
  describeTicketChange,
  formatLines,
  type AssignmentLabeler,
  type ValueLabeler,
} from "./describe.js";

export interface ToolDeps {
  service: GlpiService;
  approval: ApprovalStore;
  store: EventStore;
  cfg: ResolvedConfig;
  resolveScope?: (session?: McpAuthSession) => Pick<SessionScope, "service" | "approval">;
}

/** Sérialise une réponse en JSON (les retours FastMCP peuvent être un string). */
function json(v: unknown): string {
  return JSON.stringify(v, null, 2);
}

/** Réponse de staging : expose l'action_id attendue par glpi_confirm_action/cancel. */
function pendingJson(view: ReturnType<ApprovalStore["stage"]>, changes: unknown): string {
  return json({
    status: "pending_approval",
    action_id: view.id,
    summary: view.summary,
    detail: view.detail,
    expiresAt: view.expiresAt,
    changes,
  });
}

/** Wrapper : capture les erreurs GLPI en réponse structurée. */
function guard(
  fn: (args: any, ctx: any) => Promise<string>,
): (args: any, ctx: any) => Promise<string> {
  return async (args, ctx) => {
    try {
      return await fn(args, ctx);
    } catch (e) {
      if (e instanceof GlpiError) {
        return json({
          error: e.code,
          message: e.message,
          status: e.status,
          ...(e.detail !== undefined ? { detail: e.detail } : {}),
        });
      }
      return json({ error: "INTERNAL", message: (e as Error).message });
    }
  };
}

/**
 * Enregistre tous les outils MCP sur le serveur. Les outils d'écriture se
 * terminent par `_plan` (staging) et sont exécutés par `glpi_confirm_action`.
 */
export function registerTools(server: FastMCP<McpAuthSession>, deps: ToolDeps): void {
  const { cfg, resolveScope } = deps;
  const ro = cfg.writes.readOnly;
  const getScope = (ctx?: { session?: McpAuthSession }) =>
    resolveScope ? resolveScope(ctx?.session) : { service: deps.service, approval: deps.approval };

  // ============ ÉCRITURE : expressions communes ============
  // Champ nom pour la confirmation
  const statusField = z.union([z.number().int().min(1).max(6), z.enum(["new","assigned","processing","waiting","solved","closed"])]);

  // ============ LECTURE ============

  server.addTool({
    name: "glpi_search_tickets",
    description:
      "Recherche des tickets GLPI selon des critères (texte, statuts, types, assigné, demandeur, catégorie). Lecture seule, aucune confirmation.",
    parameters: z.object({
      query: z.string().optional().describe("Texte libre cherché dans l'intitulé"),
      statuses: z.array(z.number().int()).optional().describe("Statuts : 1 Nouveau, 2 Affecté, 3 En cours, 4 En attente, 5 Résolu, 6 Clos"),
      types: z.array(z.number().int()).optional().describe("Types : 1 Incident, 2 Demande"),
      assignedToUserId: z.number().int().optional().describe("ID du technicien assigné"),
      requesterUserId: z.number().int().optional().describe("ID du demandeur"),
      categoryId: z.number().int().optional().describe("ID de catégorie (sous-catégories incluses)"),
      limit: z.number().int().min(1).max(500).default(50),
      sort: z.string().optional().describe("Champ de tri (ex: date_mod)"),
      order: z.enum(["ASC", "DESC"]).default("DESC"),
    }),
    annotations: { readOnlyHint: true },
    execute: guard(async ({ query, statuses, types, assignedToUserId, requesterUserId, categoryId, limit, sort, order }, ctx) => {
      const { service } = getScope(ctx);
      const rows = await service.searchTickets({
        query, statuses, types, assignedToUserId, requesterUserId, categoryId,
        limit, sort, order,
      });
      return json(rows);
    }),
  });

  server.addTool({
    name: "glpi_get_ticket",
    description: "Retourne le détail complet d'un ticket GLPI par son id. Lecture seule.",
    parameters: z.object({ id: z.number().int() }),
    annotations: { readOnlyHint: true },
    execute: guard(async ({ id }, ctx) => json(await getScope(ctx).service.getTicket(id))),
  });

  server.addTool({
    name: "glpi_get_ticket_timeline",
    description: "Timeline chronologique d'un ticket : suivis + tâches + solutions + documents. Lecture seule.",
    parameters: z.object({ id: z.number().int() }),
    annotations: { readOnlyHint: true },
    execute: guard(async ({ id }, ctx) => json(await getScope(ctx).service.getTimeline(id))),
  });

  server.addTool({
    name: "glpi_get_ticket_followups",
    description: "Liste les suivis (mentions) d'un ticket. Lecture seule.",
    parameters: z.object({ id: z.number().int() }),
    annotations: { readOnlyHint: true },
    execute: guard(async ({ id }, ctx) => json(await getScope(ctx).service.getFollowups(id))),
  });

  server.addTool({
    name: "glpi_get_ticket_tasks",
    description: "Liste les tâches d'un ticket. Lecture seule.",
    parameters: z.object({ id: z.number().int() }),
    annotations: { readOnlyHint: true },
    execute: guard(async ({ id }, ctx) => json(await getScope(ctx).service.getTasks(id))),
  });

  server.addTool({
    name: "glpi_get_ticket_solutions",
    description: "Liste les solutions d'un ticket. Lecture seule.",
    parameters: z.object({ id: z.number().int() }),
    annotations: { readOnlyHint: true },
    execute: guard(async ({ id }, ctx) => json(await getScope(ctx).service.getSolutions(id))),
  });

  server.addTool({
    name: "glpi_get_ticket_history",
    description: "Historique (log) d'un ticket. Lecture seule.",
    parameters: z.object({ id: z.number().int() }),
    annotations: { readOnlyHint: true },
    execute: guard(async ({ id }, ctx) => json(await getScope(ctx).service.getHistory(id))),
  });

  server.addTool({
    name: "glpi_search_users",
    description: "Recherche des utilisateurs GLPI (nom, prénom, email contiennent). Lecture seule.",
    parameters: z.object({ query: z.string().optional(), limit: z.number().int().min(1).max(100).default(20) }),
    annotations: { readOnlyHint: true },
    execute: guard(async ({ query, limit }, ctx) => json(await getScope(ctx).service.searchUsers(query, limit))),
  });

  server.addTool({
    name: "glpi_get_user",
    description:
      "Fiche utilisateur GLPI complète : identité, DN LDAP (user_dn), annuaire d'authentification (auths_id + auths_id_name), profil par défaut, titre, localisation, emails (table UserEmail, absents de la fiche brute), état de synchronisation LDAP. Les attributs de l'annuaire AD (mail/title/department/memberof) ne sont PAS stockés par GLPI : les lire par ADSI. Lecture seule.",
    parameters: z.object({ id: z.number().int() }),
    annotations: { readOnlyHint: true },
    execute: guard(async ({ id }, ctx) => json(await getScope(ctx).service.getUser(id))),
  });

  server.addTool({
    name: "glpi_get_asset_info",
    description:
      "Fiche complète d'un poste GLPI à partir d'une valeur unique (n° de série, n° d'inventaire ou nom) : ordinateur, utilisateur associé, périphériques liés (moniteurs, imprimantes...) et consommables rattachés (attribution native OU mention du serial en commentaire d'un lot). Lecture seule.",
    parameters: z.object({
      query: z.string().min(1).describe("Serial, n° d'inventaire ou nom du poste (ex: 5XWV4C4, HLDCHA-INFSR)"),
    }),
    annotations: { readOnlyHint: true },
    execute: guard(async ({ query }, ctx) => json(await getScope(ctx).service.getAssetInfo(query))),
  });

  server.addTool({
    name: "glpi_get_user_consumables",
    description:
      "Consommables DONNÉS à un utilisateur GLPI, par l'attribution native de GLPI (« Donné à » : unités remises à l'utilisateur lui-même ou aux postes qui lui sont affectés). Ne s'appuie PAS sur les commentaires des informations financières/administratives des lots. Lecture seule.",
    parameters: z.object({
      user_id: z.number().int().describe("ID GLPI de l'utilisateur (voir glpi_search_users)"),
      include_devices: z
        .boolean()
        .default(true)
        .describe("Inclure les consommables remis aux postes de l'utilisateur"),
    }),
    annotations: { readOnlyHint: true },
    execute: guard(async ({ user_id, include_devices }, ctx) =>
      json(await getScope(ctx).service.getUserConsumables(user_id, { includeDevices: include_devices })),
    ),
  });

  server.addTool({
    name: "glpi_search_assets",
    description: "Recherche de matériels GLPI (Computer, Printer, NetworkEquipment, Monitor, Phone...). Lecture seule.",
    parameters: z.object({
      itemtype: z.enum(["Computer", "Printer", "NetworkEquipment", "Monitor", "Phone", "Software", "Peripheral", "Rack"]).default("Computer"),
      query: z.string().optional(),
      limit: z.number().int().min(1).max(100).default(20),
    }),
    annotations: { readOnlyHint: true },
    execute: guard(async ({ itemtype, query, limit }, ctx) => json(await getScope(ctx).service.searchAssets(itemtype, query, limit))),
  });

  server.addTool({
    name: "glpi_search_groups",
    description: "Recherche de groupes GLPI. Lecture seule.",
    parameters: z.object({ query: z.string().optional(), limit: z.number().int().min(1).max(100).default(20) }),
    annotations: { readOnlyHint: true },
    execute: guard(async ({ query, limit }, ctx) => json(await getScope(ctx).service.searchGroups(query, limit))),
  });

  server.addTool({
    name: "glpi_search_entities",
    description: "Recherche d'entités GLPI. Lecture seule.",
    parameters: z.object({ query: z.string().optional(), limit: z.number().int().min(1).max(100).default(20) }),
    annotations: { readOnlyHint: true },
    execute: guard(async ({ query, limit }, ctx) => json(await getScope(ctx).service.searchEntities(query, limit))),
  });

  server.addTool({
    name: "glpi_search_categories",
    description: "Recherche de catégories de tickets (ITILCategory). Lecture seule.",
    parameters: z.object({ query: z.string().optional(), limit: z.number().int().min(1).max(100).default(20) }),
    annotations: { readOnlyHint: true },
    execute: guard(async ({ query, limit }, ctx) => json(await getScope(ctx).service.searchCategories(query, limit))),
  });

  server.addTool({
    name: "glpi_get_instance_info",
    description:
      "Identifie l'instance GLPI sur laquelle GLPIA est connecté — à appeler en début de session ou avant toute écriture. " +
      "Renvoie l'URL, le préfixe et la version d'API, le mode d'authentification, la version du serveur GLPI, " +
      "ainsi que l'identité de la session (login, profil actif, entité active, profils et entités disponibles) " +
      "et une empreinte de volume (nombre de tickets, utilisateurs, postes, entités). Permet de vérifier " +
      "qu'on ne travaille pas sur la production par erreur. Lecture seule.",
    parameters: z.object({}),
    annotations: { readOnlyHint: true },
    execute: guard(async (_args, ctx) => json(await getScope(ctx).service.getInstanceInfo())),
  });

  // ============ ÉVÉNEMENTS ============

  server.addTool({
    name: "glpi_events_pending",
    description:
      "Liste les événements GLPI détectés mais pas encore injectés dans le contexte agent. À consulter à chaque tour pour réagir aux modifications externes (nouveaux suivis, statuts...). Lecture seule.",
    parameters: z.object({
      agent: z.string().optional().describe("Filtre par file d'agent (optionnel)"),
      limit: z.number().int().min(1).max(100).default(50),
    }),
    annotations: { readOnlyHint: true },
    execute: guard(async ({ agent, limit }) => json(await deps.store.listPending(agent, limit))),
  });

  server.addTool({
    name: "glpi_events_consume",
    description:
      "Marque des événements comme consommés (par leurs id) pour ne jamais les réinjecter. Appeler APRES avoir présenté l'événement à l'utilisateur.",
    parameters: z.object({ ids: z.array(z.number().int()).min(1) }),
    execute: async ({ ids }) => json({ consumed: deps.store.markConsumed(ids) }),
  });

  // ============ APPROBATION (2 phases) ============

  server.addTool({
    name: "glpi_pending_actions",
    description:
      "Liste les actions d'écriture en attente de confirmation utilisateur. Lecture seule.",
    parameters: z.object({}),
    annotations: { readOnlyHint: true },
    execute: async (_args, ctx) => json(getScope(ctx).approval.list()),
  });

  server.addTool({
    name: "glpi_cancel_action",
    description: "Annule une action d'écriture en attente (par son action_id) sans rien modifier dans GLPI.",
    parameters: z.object({ action_id: z.string() }),
    execute: async ({ action_id }, ctx) => json({ cancelled: getScope(ctx).approval.cancel(action_id) }),
  });

  server.addTool({
    name: "glpi_confirm_action",
    description:
      "EXÉCUTE une action d'écriture en attente de confirmation. Cette action doit avoir été préparée par un outil '_plan' et présenter un résumé lisible à l'utilisateur ; n'appeler qu'après confirmation explicite. Lève une erreur si l'action est inconnue ou expirée.",
    parameters: z.object({ action_id: z.string() }),
    execute: async ({ action_id }, ctx) => {
      const { result, action } = await getScope(ctx).approval.confirm(action_id);
      return json({
        status: "confirmed",
        action: action.summary,
        result,
      });
    },
  });

  // ============ ÉCRITURE (staging) ============
  // En mode lecture seule, ces outils renvoient une erreur explicite.

  server.addTool({
    name: "glpi_add_followup_plan",
    description:
      "Prépare l'ajout d'un suivi à un ticket — ou d'une NOTE PRIVÉE avec is_private=true (suivi privé GLPI : invisible du demandeur dans la timeline, usage courant pour les identifiants internes). NE MODIFIE RIEN : renvoie un action_id à confirmer via glpi_confirm_action après validation utilisateur.",
    parameters: z.object({
      ticket_id: z.number().int(),
      content: z.string().min(1),
      is_private: z.boolean().default(false),
    }),
    execute: guard(async (args, ctx) => {
      if (ro) return json({ error: "READONLY", message: "Serveur en lecture seule" });
      const { service, approval } = getScope(ctx);
      const current = await service.getTicket(args.ticket_id);
      const lines = describeFollowup(current, args.content, args.is_private);
      const view = approval.stage({
        kind: "ticket.followup",
        summary: `Ajouter un suivi au ticket #${args.ticket_id} ?`,
        detail: formatLines(lines),
        execute: () => service.addFollowup(args.ticket_id, args.content, args.is_private),
      });
      return pendingJson(view, lines);
    }),
  });

  server.addTool({
    name: "glpi_add_solution_plan",
    description:
      "Prépare l'ajout d'une solution à un ticket. NE MODIFIE RIEN : renvoie un action_id à confirmer.",
    parameters: z.object({
      ticket_id: z.number().int(),
      content: z.string().min(1),
      status: statusField.default("solved"),
    }),
    execute: guard(async (args, ctx) => {
      if (ro) return json({ error: "READONLY", message: "Serveur en lecture seule" });
      const { service, approval } = getScope(ctx);
      const status = typeof args.status === "string" ? (STATUS_ENUM[args.status] ?? 5) : args.status;
      const current = await service.getTicket(args.ticket_id);
      const lines = describeSolution(current, args.content, status, service);
      const view = approval.stage({
        kind: "ticket.solution",
        summary: `Ajouter une solution au ticket #${args.ticket_id} ?`,
        detail: formatLines(lines),
        execute: () => service.addSolution(args.ticket_id, args.content, status),
      });
      return pendingJson(view, lines);
    }),
  });

  server.addTool({
    name: "glpi_update_ticket_plan",
    description:
      "Prépare la modification d'un ticket (statut, priorité, urgence, impact, catégorie, titre...). NE MODIFIE RIEN : renvoie un action_id à confirmer.",
    parameters: z.object({
      id: z.number().int(),
      fields: z
        .object({
          status: statusField.optional(),
          priority: z.number().int().min(1).max(6).optional(),
          urgency: z.number().int().min(1).max(6).optional(),
          impact: z.number().int().min(1).max(6).optional(),
          itilcategories_id: z.number().int().optional(),
          type: z.number().int().min(1).max(2).optional(),
          name: z.string().optional(),
        })
        .refine((f) => Object.keys(f).length > 0, { message: "Au moins un champ à modifier" }),
    }),
    execute: guard(async (args, ctx) => {
      if (ro) return json({ error: "READONLY", message: "Serveur en lecture seule" });
      const { service, approval } = getScope(ctx);
      const current = await service.getTicket(args.id);
      const fields: Record<string, unknown> = { ...args.fields } as Record<string, unknown>;
      if (typeof fields.status === "string") fields.status = STATUS_ENUM[fields.status];
      const valueLabel = await makeValueLabeler(service, current, fields);
      const { lines, summary } = await describeTicketChange(service, current, fields, valueLabel);
      const view = approval.stage({
        kind: "ticket.update",
        summary: `${summary} ?`,
        detail: formatLines(lines),
        execute: () => service.updateTicket(args.id, fields),
      });
      return pendingJson(view, lines);
    }),
  });

  server.addTool({
    name: "glpi_assign_ticket_plan",
    description:
      "Prépare l'assignation d'un ticket (technicien(s) ou groupe). NE MODIFIE RIEN : renvoie un action_id à confirmer.",
    parameters: z.object({
      ticket_id: z.number().int(),
      users_id: z.array(z.number().int()).optional().describe("IDs technicien(s) à assigner"),
      groups_id: z.array(z.number().int()).optional().describe("IDs de groupe(s) à assigner"),
      type: z.enum(["assignee", "requester"]).default("assignee"),
    }),
    execute: guard(async (args, ctx) => {
      if (ro) return json({ error: "READONLY", message: "Serveur en lecture seule" });
      const { service, approval } = getScope(ctx);
      const t = args.type === "requester" ? TicketUserType.REQUESTER : TicketUserType.ASSIGNEE;
      const current = await service.getTicket(args.ticket_id);
      const assignLabel = await makeAssignmentLabeler(service, current, args.users_id ?? [], args.groups_id ?? []);
      const { lines, summary } = describeAssignment(current, {
        users_id: args.users_id,
        groups_id: args.groups_id,
        type: t,
      }, assignLabel);
      const view = approval.stage({
        kind: "ticket.assign",
        summary: `${summary} ?`,
        detail: formatLines(lines),
        execute: async () => {
          const results: unknown[] = [];
          if (args.users_id?.length) {
            results.push(await service.assignTicketUsers(args.ticket_id, args.users_id, t));
          }
          if (args.groups_id?.length) {
            results.push(await service.assignTicketGroups(args.ticket_id, args.groups_id, t));
          }
          return results;
        },
      });
      return pendingJson(view, lines);
    }),
  });

  server.addTool({
    name: "glpi_create_ticket_plan",
    description:
      "Prépare la création d'un nouveau ticket GLPI. NE CRÉE RIEN : renvoie un action_id à confirmer via glpi_confirm_action.",
    parameters: z.object({
      name: z.string().min(1).describe("Intitulé du ticket"),
      content: z.string().min(1).describe("Description"),
      type: z.enum(["incident", "request"]).default("incident"),
      priority: z.number().int().min(1).max(6).optional(),
      urgency: z.number().int().min(1).max(6).optional(),
      impact: z.number().int().min(1).max(6).optional(),
      itilcategories_id: z.number().int().optional(),
      users_id_recipient: z.number().int().optional().describe("Demandeur"),
      users_id_assign: z.number().int().optional().describe("Technicien"),
      entities_id: z.number().int().optional(),
    }),
    execute: guard(async (args, ctx) => {
      if (ro) return json({ error: "READONLY", message: "Serveur en lecture seule" });
      const { service, approval } = getScope(ctx);
      const fields: Record<string, unknown> = {
        name: args.name,
        content: args.content,
        type: args.type === "incident" ? 1 : 2,
      };
      if (args.priority !== undefined) fields.priority = args.priority;
      if (args.urgency !== undefined) fields.urgency = args.urgency;
      if (args.impact !== undefined) fields.impact = args.impact;
      if (args.itilcategories_id !== undefined) fields.itilcategories_id = args.itilcategories_id;
      if (args.users_id_recipient !== undefined) fields.users_id_recipient = args.users_id_recipient;
      if (args.users_id_assign !== undefined) fields.users_id_assign = args.users_id_assign;
      if (args.entities_id !== undefined) fields.entities_id = args.entities_id;
      const lines = [
        { field: "Création", from: "", to: `Ticket "${args.name}"` },
        { field: "Description", from: "", to: `"${args.content}"` },
        { field: "Type", from: "", to: args.type },
      ];
      if (args.priority !== undefined) lines.push({ field: "Priorité", from: "", to: service.priorityLabel(args.priority) });
      const view = approval.stage({
        kind: "ticket.create",
        summary: "Créer un nouveau ticket ?",
        detail: formatLines(lines),
        execute: () => service.createTicket(fields),
      });
      return pendingJson(view, lines);
    }),
  });

}

const STATUS_ENUM: Record<string, number> = {
  new: 1,
  assigned: 2,
  processing: 3,
  waiting: 4,
  solved: 5,
  closed: 6,
};

/**
 * Prépare le rendu des libellés d'une assignation : « 123 — rdupont (Robin
 * DUPONT) » plutôt qu'un identifiant nu dans la boîte de confirmation. Les
 * libellés sont résolus AVANT le rendu (les descripteurs sont synchrones) ;
 * un identifiant non résolu reste affiché tel quel.
 */
async function makeAssignmentLabeler(
  service: GlpiService,
  current: TicketRef,
  userIds: number[],
  groupIds: number[],
): Promise<AssignmentLabeler> {
  const fromId =
    typeof current.users_id_assign === "number"
      ? current.users_id_assign
      : typeof current.users_id_recipient === "number"
        ? current.users_id_recipient
        : null;
  const [userLabels, groupLabels, fromLabel] = await Promise.all([
    service.resolver.labels("User", userIds),
    service.resolver.labels("Group", groupIds),
    fromId ? service.resolver.label("User", fromId) : Promise.resolve(null),
  ]);
  const users = new Map<number, string>(userIds.map((id, i) => [id, userLabels[i] ?? ""]));
  const groups = new Map<number, string>(groupIds.map((id, i) => [id, groupLabels[i] ?? ""]));
  return (itemtype, ids) => {
    const list = Array.isArray(ids) ? ids : ids === null || ids === undefined ? [] : [ids];
    if (list.length === 0) return "Aucun";
    return list
      .map((id) => {
        const resolved =
          (itemtype === "User" ? users.get(id) : groups.get(id)) ||
          (itemtype === "User" && id === fromId ? fromLabel : null);
        return resolved ? `${id} — ${resolved}` : String(id);
      })
      .join(", ");
  };
}

/**
 * Prépare le rendu des libellés d'une modification de ticket : une catégorie
 * ITIL s'affiche par son nom (« 7 — Application(s) constructeur > DBS ») et
 * non par son identifiant.
 */
async function makeValueLabeler(
  service: GlpiService,
  current: TicketRef,
  updates: Record<string, unknown>,
): Promise<ValueLabeler> {
  const newId = typeof updates.itilcategories_id === "number" ? updates.itilcategories_id : null;
  const curId = typeof current.itilcategories_id === "number" ? current.itilcategories_id : null;
  const [newLabel, curLabel] = await Promise.all([
    newId ? service.resolver.label("ITILCategory", newId) : Promise.resolve(null),
    curId ? service.resolver.label("ITILCategory", curId) : Promise.resolve(null),
  ]);
  return (field, value) => {
    if (field !== "itilcategories_id") return null;
    const n = Number(value);
    if (newId !== null && n === newId && newLabel) return `${n} — ${newLabel}`;
    if (curId !== null && n === curId && curLabel) return `${n} — ${curLabel}`;
    return null;
  };
}
