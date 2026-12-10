import { z } from "zod";
import type { FastMCP } from "fastmcp";
import {
  GlpiError,
  SolutionApprovalStatus,
  TaskState,
  TicketUserType,
  fieldToItemtype,
  idValues,
  parseStatusValue,
  parseTypeValue,
  type GlpiService,
} from "@pablo/glpi-api";
import {
  publicConfigView,
  type ResolvedConfig,
  type ToolGroup,
} from "../config.js";
import type { EventStore } from "../events/store.js";
import type { ApprovalStore } from "./approval.js";
import {
  describeAssignment,
  describeFollowup,
  describeSolution,
  describeTask,
  describeTicketChange,
  formatLines,
  type AssignmentLabeler,
  type ValueLabeler,
} from "./describe.js";
import type { McpAuthSession, SessionScope } from "./scopes.js";

export interface ToolDeps {
  config: ResolvedConfig;
  service: GlpiService;
  approval: ApprovalStore;
  store: EventStore;
  resolveScope?: (session?: McpAuthSession) => Pick<SessionScope, "service" | "approval">;
}

function jsonText(data: unknown): string {
  return JSON.stringify(data, null, 2);
}

function formatError(err: unknown): string {
  if (err instanceof GlpiError) {
    return jsonText({
      error: err.code,
      status: err.status ?? null,
      message: err.message,
      details: err.detail ?? null,
    });
  }
  return jsonText({ error: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) });
}

function guard<TArgs, TCtx>(
  fn: (args: TArgs, ctx: TCtx) => Promise<string>,
): (args: TArgs, ctx: TCtx) => Promise<string> {
  return async (args, ctx) => {
    try {
      return await fn(args, ctx);
    } catch (e) {
      return formatError(e);
    }
  };
}

/**
 * Pré-résout les libellés d'identifiants présents dans un objet d'updates
 * pour afficher un récapitulatif humain avant confirmation.
 */
async function makeValueLabeler(
  service: GlpiService,
  updates: Record<string, unknown>,
): Promise<ValueLabeler> {
  const jobs: Array<{ key: string; itemtype: string; ids: number[] }> = [];
  for (const [k, v] of Object.entries(updates)) {
    const itemtype = fieldToItemtype(k);
    if (!itemtype) continue;
    const ids = idValues(v);
    if (ids.length > 0) jobs.push({ key: k, itemtype, ids });
  }
  const map = new Map<string, string>();
  await Promise.all(
    jobs.map(async (j) => {
      const labels = await service.resolver.labels(j.itemtype, j.ids);
      const text = j.ids
        .map((id, i) => (labels[i] ? `${labels[i]} (#${id})` : `#${id}`))
        .join(", ");
      map.set(`${j.key}:${j.ids.join(",")}`, text);
    }),
  );
  return (field, value) => {
    const ids = idValues(value);
    if (ids.length === 0) return null;
    return map.get(`${field}:${ids.join(",")}`) ?? null;
  };
}

async function makeAssignmentLabeler(
  service: GlpiService,
  body: { users_id?: number[]; groups_id?: number[] },
): Promise<AssignmentLabeler> {
  const uIds = [...new Set(body.users_id ?? [])].filter((n) => n > 0);
  const gIds = [...new Set(body.groups_id ?? [])].filter((n) => n > 0);
  const [uLabels, gLabels] = await Promise.all([
    uIds.length ? service.resolver.labels("User", uIds) : Promise.resolve([]),
    gIds.length ? service.resolver.labels("Group", gIds) : Promise.resolve([]),
  ]);
  const uMap = new Map<number, string>();
  uIds.forEach((id, i) => {
    if (uLabels[i]) uMap.set(id, `${uLabels[i]} (#${id})`);
  });
  const gMap = new Map<number, string>();
  gIds.forEach((id, i) => {
    if (gLabels[i]) gMap.set(id, `${gLabels[i]} (#${id})`);
  });
  return (itemtype, ids) => {
    const list = idValues(ids);
    if (list.length === 0) return "Aucun";
    const dict = itemtype === "User" ? uMap : gMap;
    return list.map((id) => dict.get(id) ?? `#${id}`).join(", ");
  };
}

function assertWritable(cfg: ResolvedConfig): void {
  if (cfg.writes.readOnly) {
    throw new GlpiError(
      "READ_ONLY",
      "Serveur GLPIA configuré en lecture seule (GLPI_READONLY=true). Passez GLPI_READONLY=false pour activer les écritures.",
    );
  }
}

/**
 * Enregistre l'ensemble des outils MCP GLPIA sur le serveur FastMCP,
 * en respectant les filtres configurables (`MCP_ENABLED_TOOL_GROUPS`,
 * `MCP_DISABLED_TOOLS`, `GLPI_HIDE_WRITE_TOOLS_IN_READONLY`).
 * Retourne la liste des noms d'outils effectivement enregistrés.
 */
export function registerTools(server: FastMCP<McpAuthSession>, deps: ToolDeps): string[] {
  const { config, service: defaultService, approval: defaultApproval, store, resolveScope } = deps;
  const scopeOf = (ctx?: { session?: McpAuthSession }): Pick<SessionScope, "service" | "approval"> =>
    resolveScope ? resolveScope(ctx?.session) : { service: defaultService, approval: defaultApproval };

  const enabledGroups = new Set<ToolGroup>(config.mcp.enabledToolGroups);
  const disabledTools = new Set<string>(config.mcp.disabledTools.map((t) => t.toLowerCase()));
  const registered: string[] = [];

  const addTool = <TParams extends z.ZodTypeAny>(
    group: ToolGroup,
    def: {
      name: string;
      description: string;
      parameters: TParams;
      readOnly?: boolean;
      destructive?: boolean;
      idempotent?: boolean;
      execute: (args: z.infer<TParams>, ctx: { session?: McpAuthSession }) => Promise<string>;
    },
  ): void => {
    if (!enabledGroups.has(group)) return;
    if (disabledTools.has(def.name.toLowerCase())) return;
    if (
      config.writes.readOnly &&
      config.writes.hideWriteToolsInReadOnly &&
      (group === "write" || group === "approval")
    ) {
      return;
    }
    const readOnlyHint = def.readOnly ?? group === "read";
    registered.push(def.name);
    server.addTool({
      name: def.name,
      description: def.description,
      parameters: def.parameters,
      annotations: {
        readOnlyHint,
        destructiveHint: def.destructive ?? false,
        idempotentHint: def.idempotent ?? readOnlyHint,
        openWorldHint: group === "read" || group === "write",
      },
      execute: guard(def.execute),
    });
  };

  const maxLimit = config.service.maxLimit;
  const defaultLimit = config.service.defaultLimit;

  // ===================== LECTURE — DIAGNOSTIC =====================

  addTool("read", {
    name: "glpi_get_instance_info",
    description:
      "Identifie l'instance GLPI connectée (URL, version, utilisateur/profil actif, compteurs) ainsi que la configuration active du serveur MCP (sans aucun secret).",
    parameters: z.object({}),
    execute: async (_args, ctx) => {
      const info = await scopeOf(ctx).service.getInstanceInfo();
      return jsonText({
        ...info,
        mcp_config: publicConfigView(config),
      });
    },
  });

  // ===================== LECTURE — TICKETS =====================

  addTool("read", {
    name: "glpi_search_tickets",
    description:
      "Recherche des tickets GLPI et renvoie une liste normalisée avec champs nommés et libellés humains (status, type, priority, urgency, impact, category, entity, requesters, assignees, assigned_groups). Supporte les filtres multiples (statuts/types par code ou nom), dates, entité, catégorie et critères avancés.",
    parameters: z.object({
      query: z.string().optional().describe("Texte recherché dans le titre du ticket"),
      statuses: z
        .array(z.union([z.number().int().min(1).max(6), z.string()]))
        .optional()
        .describe("Statuts GLPI : 1/new, 2/assigned, 3/processing, 4/waiting, 5/solved, 6/closed"),
      types: z
        .array(z.union([z.number().int().min(1).max(2), z.string()]))
        .optional()
        .describe("Types de ticket : 1/incident, 2/request (ou demande)"),
      priorities: z
        .array(z.number().int().min(1).max(6))
        .optional()
        .describe("Priorités (1 Très basse .. 6 Critique)"),
      urgencies: z
        .array(z.number().int().min(1).max(6))
        .optional()
        .describe("Urgences (1 Très basse .. 6 Critique)"),
      impacts: z
        .array(z.number().int().min(1).max(6))
        .optional()
        .describe("Impacts (1 Très faible .. 6 Majeur)"),
      assigned_to_user_id: z.number().int().positive().optional().describe("ID du technicien assigné"),
      assigned_to_group_id: z.number().int().positive().optional().describe("ID du groupe assigné"),
      requester_user_id: z.number().int().positive().optional().describe("ID du demandeur"),
      category_id: z.number().int().positive().optional().describe("ID de catégorie ITIL (inclut les sous-catégories)"),
      entity_id: z.number().int().min(0).optional().describe("ID d'entité GLPI (0 = Entité racine, inclut les sous-entités)"),
      date_from: z.string().optional().describe("Date d'ouverture minimale (ISO ou YYYY-MM-DD HH:MM:SS)"),
      date_to: z.string().optional().describe("Date d'ouverture maximale (ISO ou YYYY-MM-DD HH:MM:SS)"),
      date_since: z.string().optional().describe("Modifiés après cette date (ISO ou YYYY-MM-DD HH:MM:SS)"),
      sort: z.string().optional().describe("Champ de tri (ex. id, date, date_mod, priority, status)"),
      order: z.enum(["ASC", "DESC"]).default("DESC").describe("Sens du tri"),
      limit: z.number().int().min(1).max(maxLimit).default(defaultLimit),
      criteria: z
        .array(
          z.object({
            field: z.union([z.string(), z.number()]),
            searchtype: z
              .enum(["contains", "equals", "notequals", "is", "isnot", "under", "notunder", "morethan", "lessthan"])
              .optional(),
            value: z.union([z.string(), z.number()]),
            link: z.enum(["AND", "OR", "AND NOT", "OR NOT"]).optional(),
          }),
        )
        .optional()
        .describe("Critères de recherche GLPI avancés complémentaires"),
    }),
    execute: async (a, ctx) => {
      const tickets = await scopeOf(ctx).service.searchTickets({
        query: a.query,
        statuses: a.statuses,
        types: a.types,
        priorities: a.priorities,
        urgencies: a.urgencies,
        impacts: a.impacts,
        assignedToUserId: a.assigned_to_user_id,
        assignedToGroupId: a.assigned_to_group_id,
        requesterUserId: a.requester_user_id,
        categoryId: a.category_id,
        entityId: a.entity_id,
        dateFrom: a.date_from,
        dateTo: a.date_to,
        dateSince: a.date_since,
        sort: a.sort,
        order: a.order,
        limit: a.limit,
        criteria: a.criteria,
      });
      return jsonText({ count: tickets.length, tickets });
    },
  });

  addTool("read", {
    name: "glpi_get_ticket",
    description:
      "Récupère la fiche complète et normalisée d'un ticket GLPI : titre, description en texte clair, statut/type/priorité/urgence/impact avec libellés, catégorie, entité, lieu, demandeurs, techniciens, observateurs, groupes et dates clés.",
    parameters: z.object({ ticket_id: z.number().int().positive() }),
    execute: async ({ ticket_id }, ctx) => jsonText(await scopeOf(ctx).service.getTicket(ticket_id)),
  });

  addTool("read", {
    name: "glpi_get_ticket_timeline",
    description:
      "Retourne la timeline chronologique unifiée d'un ticket (suivis publics et privés, tâches, solutions, documents et validations) avec auteurs résolus et texte lisible.",
    parameters: z.object({ ticket_id: z.number().int().positive() }),
    execute: async ({ ticket_id }, ctx) => {
      const items = await scopeOf(ctx).service.getTimeline(ticket_id);
      return jsonText({ ticket_id, count: items.length, timeline: items });
    },
  });

  addTool("read", {
    name: "glpi_get_ticket_followups",
    description: "Liste les suivis et notes privées d'un ticket GLPI avec auteurs, visibilité et texte nettoyé.",
    parameters: z.object({ ticket_id: z.number().int().positive() }),
    execute: async ({ ticket_id }, ctx) => {
      const followups = await scopeOf(ctx).service.getFollowups(ticket_id);
      return jsonText({ ticket_id, count: followups.length, followups });
    },
  });

  addTool("read", {
    name: "glpi_get_ticket_tasks",
    description: "Liste les tâches d'un ticket GLPI (état lisible, technicien/groupe assigné, durée, dates et contenu).",
    parameters: z.object({ ticket_id: z.number().int().positive() }),
    execute: async ({ ticket_id }, ctx) => {
      const tasks = await scopeOf(ctx).service.getTasks(ticket_id);
      return jsonText({ ticket_id, count: tasks.length, tasks });
    },
  });

  addTool("read", {
    name: "glpi_get_ticket_solutions",
    description: "Liste les solutions proposées/approuvées d'un ticket GLPI (auteur, approbateur, statut d'approbation et contenu).",
    parameters: z.object({ ticket_id: z.number().int().positive() }),
    execute: async ({ ticket_id }, ctx) => {
      const solutions = await scopeOf(ctx).service.getSolutions(ticket_id);
      return jsonText({ ticket_id, count: solutions.length, solutions });
    },
  });

  addTool("read", {
    name: "glpi_get_ticket_documents",
    description: "Liste les documents et pièces jointes liés à un ticket GLPI (nom, fichier, type MIME, date, auteur).",
    parameters: z.object({ ticket_id: z.number().int().positive() }),
    execute: async ({ ticket_id }, ctx) => {
      const documents = await scopeOf(ctx).service.getDocuments(ticket_id);
      return jsonText({ ticket_id, count: documents.length, documents });
    },
  });

  addTool("read", {
    name: "glpi_get_ticket_validations",
    description: "Liste les demandes d'approbation / validation d'un ticket GLPI (demandeur, valideur, statut et commentaires).",
    parameters: z.object({ ticket_id: z.number().int().positive() }),
    execute: async ({ ticket_id }, ctx) => {
      const validations = await scopeOf(ctx).service.getValidations(ticket_id);
      return jsonText({ ticket_id, count: validations.length, validations });
    },
  });

  addTool("read", {
    name: "glpi_get_ticket_history",
    description:
      "Historique d'audit d'un ticket GLPI avec action décodée (Création, Modification de champ...), nom de champ résolu et valeurs avant/après annotées.",
    parameters: z.object({ ticket_id: z.number().int().positive() }),
    execute: async ({ ticket_id }, ctx) => {
      const history = await scopeOf(ctx).service.getHistory(ticket_id);
      return jsonText({ ticket_id, count: history.length, history });
    },
  });

  // ===================== LECTURE — RÉFÉRENTIELS & PARC =====================

  addTool("read", {
    name: "glpi_search_users",
    description: "Recherche des utilisateurs GLPI par login, prénom, nom ou adresse email.",
    parameters: z.object({
      query: z.string().optional().describe("Texte recherché (login, prénom, nom ou email)"),
      limit: z.number().int().min(1).max(maxLimit).default(defaultLimit),
    }),
    execute: async ({ query, limit }, ctx) => {
      const users = await scopeOf(ctx).service.searchUsers(query, limit);
      return jsonText({ count: users.length, users });
    },
  });

  addTool("read", {
    name: "glpi_get_user",
    description:
      "Fiche utilisateur GLPI normalisée : identité, emails, téléphones, mode d'authentification lisible, annuaire LDAP, profil/entité/lieu par défaut.",
    parameters: z.object({ user_id: z.number().int().positive() }),
    execute: async ({ user_id }, ctx) => jsonText(await scopeOf(ctx).service.getUser(user_id)),
  });

  addTool("read", {
    name: "glpi_search_groups",
    description: "Recherche des groupes GLPI par nom ou nom complet, avec rôles (demandeur, assigné, observateur).",
    parameters: z.object({
      query: z.string().optional(),
      limit: z.number().int().min(1).max(maxLimit).default(defaultLimit),
    }),
    execute: async ({ query, limit }, ctx) => {
      const groups = await scopeOf(ctx).service.searchGroups(query, limit);
      return jsonText({ count: groups.length, groups });
    },
  });

  addTool("read", {
    name: "glpi_get_group",
    description: "Fiche détaillée d'un groupe GLPI (nom complet, entité, groupe parent, rôles demandeur/assigné/observateur/superviseur).",
    parameters: z.object({ group_id: z.number().int().positive() }),
    execute: async ({ group_id }, ctx) => jsonText(await scopeOf(ctx).service.getGroup(group_id)),
  });

  addTool("read", {
    name: "glpi_search_entities",
    description: "Recherche des entités GLPI (avec IDs garantis, y compris 0 pour l'Entité racine).",
    parameters: z.object({
      query: z.string().optional(),
      limit: z.number().int().min(1).max(maxLimit).default(defaultLimit),
    }),
    execute: async ({ query, limit }, ctx) => {
      const entities = await scopeOf(ctx).service.searchEntities(query, limit);
      return jsonText({ count: entities.length, entities });
    },
  });

  addTool("read", {
    name: "glpi_search_categories",
    description: "Recherche des catégories ITIL GLPI (avec ID, nom complet, parent et entité).",
    parameters: z.object({
      query: z.string().optional(),
      limit: z.number().int().min(1).max(maxLimit).default(defaultLimit),
    }),
    execute: async ({ query, limit }, ctx) => {
      const categories = await scopeOf(ctx).service.searchCategories(query, limit);
      return jsonText({ count: categories.length, categories });
    },
  });

  addTool("read", {
    name: "glpi_search_assets",
    description:
      "Recherche du matériel dans le parc GLPI (Computer, Monitor, NetworkEquipment, Printer, Phone, Peripheral, Software) par nom, numéro de série ou numéro d'inventaire.",
    parameters: z.object({
      itemtype: z
        .enum(["Computer", "Monitor", "NetworkEquipment", "Printer", "Phone", "Peripheral", "Software"])
        .default("Computer"),
      query: z.string().optional().describe("Nom, numéro de série ou numéro d'inventaire"),
      limit: z.number().int().min(1).max(maxLimit).default(defaultLimit),
    }),
    execute: async ({ itemtype, query, limit }, ctx) => {
      const assets = await scopeOf(ctx).service.searchAssets(itemtype, query, limit);
      return jsonText({ itemtype, count: assets.length, assets });
    },
  });

  addTool("read", {
    name: "glpi_get_computer",
    description: "Fiche détaillée d'un poste informatique (Computer) avec statut, type, fabricant, modèle, utilisateur, lieu, entité et réseau résolus.",
    parameters: z.object({ computer_id: z.number().int().positive() }),
    execute: async ({ computer_id }, ctx) => jsonText(await scopeOf(ctx).service.getComputer(computer_id)),
  });

  addTool("read", {
    name: "glpi_get_asset_info",
    description:
      "Fiche synthétique complète d'un poste GLPI à partir d'un numéro de série, numéro d'inventaire ou nom : poste normalisé, utilisateur principal, périphériques liés (écrans, imprimantes, périphériques) et consommables associés.",
    parameters: z.object({
      query: z.string().min(1).describe("Numéro de série, numéro d'inventaire ou nom du poste"),
    }),
    execute: async ({ query }, ctx) => jsonText(await scopeOf(ctx).service.getAssetInfo(query)),
  });

  addTool("read", {
    name: "glpi_get_user_consumables",
    description:
      "Liste les consommables attribués à un utilisateur GLPI (attributions directes + via ses ordinateurs si include_devices=true).",
    parameters: z.object({
      user_id: z.number().int().positive(),
      include_devices: z.boolean().default(true).describe("Inclure les consommables attribués aux postes de l'utilisateur"),
    }),
    execute: async ({ user_id, include_devices }, ctx) =>
      jsonText(await scopeOf(ctx).service.getUserConsumables(user_id, { includeDevices: include_devices })),
  });

  // ===================== ÉVÉNEMENTS =====================

  addTool("events", {
    name: "glpi_events_pending",
    readOnly: true,
    description:
      "Liste les événements GLPI (tickets modifiés, nouveaux suivis, solutions) collectés en arrière-plan et non encore consommés.",
    parameters: z.object({
      agent: z.string().optional().describe("Filtrer sur une file d'agent spécifique"),
      limit: z.number().int().min(1).max(200).default(50),
    }),
    execute: async ({ agent, limit }) => {
      const events = store.listPending(agent, limit);
      return jsonText({ count: events.length, events });
    },
  });

  addTool("events", {
    name: "glpi_events_consume",
    description: "Marque une liste d'IDs d'événements comme consommés afin qu'ils ne soient plus reproposés.",
    parameters: z.object({ ids: z.array(z.number().int().positive()).min(1) }),
    execute: async ({ ids }) => jsonText({ consumed: store.markConsumed(ids) }),
  });

  // ===================== APPROBATION (2 TEMPS) =====================

  addTool("approval", {
    name: "glpi_pending_actions",
    readOnly: true,
    description: "Liste les actions d'écriture GLPI préparées et en attente de confirmation humaine.",
    parameters: z.object({}),
    execute: async (_args, ctx) => {
      const pending = scopeOf(ctx).approval.list();
      return jsonText({ count: pending.length, pending });
    },
  });

  addTool("approval", {
    name: "glpi_cancel_action",
    description: "Annule une action d'écriture en attente (sans aucun appel vers GLPI).",
    parameters: z.object({ pending_id: z.string().uuid() }),
    execute: async ({ pending_id }, ctx) =>
      jsonText({ cancelled: scopeOf(ctx).approval.cancel(pending_id), pending_id }),
  });

  addTool("approval", {
    name: "glpi_confirm_action",
    description:
      "Exécute réellement une action d'écriture préparée par un outil *_plan. À N'APPELER QU'APRÈS confirmation explicite de l'utilisateur sur le récapitulatif.",
    parameters: z.object({ pending_id: z.string().uuid() }),
    execute: async ({ pending_id }, ctx) => {
      assertWritable(config);
      const res = await scopeOf(ctx).approval.confirm(pending_id);
      return jsonText({ executed: true, action: res.action, glpi_result: res.result });
    },
  });

  // ===================== ÉCRITURE EN 2 TEMPS (*_plan) =====================

  addTool("write", {
    name: "glpi_create_ticket_plan",
    description:
      "PRÉPARE la création d'un ticket GLPI (aucune écriture immédiate). Renvoie un pending_id et un récapitulatif complet à soumettre à l'utilisateur avant glpi_confirm_action.",
    parameters: z.object({
      name: z.string().min(1).describe("Titre du ticket"),
      content: z.string().min(1).describe("Description du ticket"),
      type: z.union([z.number().int().min(1).max(2), z.string()]).default(1).describe("1/incident ou 2/request"),
      priority: z.number().int().min(1).max(6).default(3).describe("Priorité (1..6)"),
      urgency: z.number().int().min(1).max(6).optional().describe("Urgence (1..6)"),
      impact: z.number().int().min(1).max(6).optional().describe("Impact (1..6)"),
      itilcategories_id: z.number().int().positive().optional().describe("ID de catégorie ITIL"),
      users_id_recipient: z.number().int().positive().optional().describe("ID du demandeur (émetteur)"),
      users_id_assign: z.number().int().positive().optional().describe("ID du technicien assigné"),
      groups_id_assign: z.number().int().positive().optional().describe("ID du groupe assigné"),
      entities_id: z.number().int().min(0).optional().describe("ID de l'entité GLPI"),
    }),
    execute: async (a, ctx) => {
      assertWritable(config);
      const { service, approval } = scopeOf(ctx);
      const typeCode = parseTypeValue(a.type) ?? 1;
      const fields: Record<string, unknown> = {
        name: a.name,
        content: a.content,
        type: typeCode,
        priority: a.priority,
      };
      if (a.urgency !== undefined) fields["urgency"] = a.urgency;
      if (a.impact !== undefined) fields["impact"] = a.impact;
      if (a.itilcategories_id !== undefined) fields["itilcategories_id"] = a.itilcategories_id;
      if (a.users_id_recipient !== undefined) {
        fields["users_id_recipient"] = a.users_id_recipient;
        fields["users_id_requester"] = a.users_id_recipient;
      }
      if (a.users_id_assign !== undefined) fields["users_id_assign"] = a.users_id_assign;
      if (a.groups_id_assign !== undefined) fields["groups_id_assign"] = a.groups_id_assign;
      if (a.entities_id !== undefined) fields["entities_id"] = a.entities_id;

      const labeler = await makeValueLabeler(service, fields);
      const lines = [
        { field: "Titre", from: "", to: a.name },
        { field: "Type", from: "", to: service.typeLabel(typeCode) },
        { field: "Priorité", from: "", to: service.priorityLabel(a.priority) },
        ...(a.urgency !== undefined ? [{ field: "Urgence", from: "", to: service.urgencyLabel(a.urgency) }] : []),
        ...(a.impact !== undefined ? [{ field: "Impact", from: "", to: service.impactLabel(a.impact) }] : []),
        ...(a.itilcategories_id !== undefined
          ? [{ field: "Catégorie", from: "", to: labeler("itilcategories_id", a.itilcategories_id) ?? `#${a.itilcategories_id}` }]
          : []),
        ...(a.users_id_recipient !== undefined
          ? [{ field: "Demandeur", from: "", to: labeler("users_id_recipient", a.users_id_recipient) ?? `#${a.users_id_recipient}` }]
          : []),
        ...(a.users_id_assign !== undefined
          ? [{ field: "Technicien", from: "", to: labeler("users_id_assign", a.users_id_assign) ?? `#${a.users_id_assign}` }]
          : []),
        ...(a.groups_id_assign !== undefined
          ? [{ field: "Groupe assigné", from: "", to: labeler("groups_id_assign", a.groups_id_assign) ?? `#${a.groups_id_assign}` }]
          : []),
        ...(a.entities_id !== undefined
          ? [{ field: "Entité", from: "", to: labeler("entities_id", a.entities_id) ?? `#${a.entities_id}` }]
          : []),
        { field: "Description", from: "", to: a.content.slice(0, 200) },
      ];
      const detail = formatLines(lines);
      const staged = approval.stage({
        kind: "ticket.create",
        summary: `Créer le ticket « ${a.name} »`,
        detail,
        execute: () => service.createTicket(fields),
      });
      return jsonText({
        status: "pending_confirmation",
        pending_id: staged.id,
        summary: staged.summary,
        detail: staged.detail,
        expires_in_sec: config.writes.pendingTtlSec,
        next_step: "Présentez ce récapitulatif à l'utilisateur, puis appelez glpi_confirm_action(pending_id) après son accord.",
      });
    },
  });

  addTool("write", {
    name: "glpi_update_ticket_plan",
    description:
      "PRÉPARE la modification d'un ticket (statut, priorité, urgence, impact, type, titre, description, catégorie). Renvoie un diff lisible avant/après et un pending_id sans modifier GLPI.",
    parameters: z.object({
      ticket_id: z.number().int().positive(),
      status: z.union([z.number().int().min(1).max(6), z.string()]).optional().describe("Statut (1..6 ou nom)"),
      priority: z.number().int().min(1).max(6).optional(),
      urgency: z.number().int().min(1).max(6).optional(),
      impact: z.number().int().min(1).max(6).optional(),
      type: z.union([z.number().int().min(1).max(2), z.string()]).optional().describe("Type (1/incident, 2/request)"),
      name: z.string().min(1).optional().describe("Nouveau titre"),
      content: z.string().min(1).optional().describe("Nouvelle description"),
      itilcategories_id: z.number().int().positive().optional().describe("Nouvelle catégorie ITIL"),
    }),
    execute: async (a, ctx) => {
      assertWritable(config);
      const { service, approval } = scopeOf(ctx);
      const updates: Record<string, unknown> = {};
      if (a.status !== undefined) {
        const parsed = parseStatusValue(a.status);
        if (parsed === null) throw new GlpiError("INVALID_INPUT", `Statut GLPI invalide : ${String(a.status)}`);
        updates["status"] = parsed;
      }
      if (a.type !== undefined) {
        const parsed = parseTypeValue(a.type);
        if (parsed === null) throw new GlpiError("INVALID_INPUT", `Type GLPI invalide : ${String(a.type)}`);
        updates["type"] = parsed;
      }
      if (a.priority !== undefined) updates["priority"] = a.priority;
      if (a.urgency !== undefined) updates["urgency"] = a.urgency;
      if (a.impact !== undefined) updates["impact"] = a.impact;
      if (a.name !== undefined) updates["name"] = a.name;
      if (a.content !== undefined) updates["content"] = a.content;
      if (a.itilcategories_id !== undefined) updates["itilcategories_id"] = a.itilcategories_id;

      if (Object.keys(updates).length === 0) {
        throw new GlpiError("INVALID_INPUT", "Aucun champ à modifier fourni.");
      }

      const current = await service.getTicket(a.ticket_id);
      const labeler = await makeValueLabeler(service, updates);
      const { lines, summary } = await describeTicketChange(service, current, updates, labeler);
      const detail = formatLines(lines);
      const staged = approval.stage({
        kind: "ticket.update",
        summary,
        detail,
        execute: () => service.updateTicket(a.ticket_id, updates),
      });
      return jsonText({
        status: "pending_confirmation",
        pending_id: staged.id,
        summary: staged.summary,
        detail: staged.detail,
        expires_in_sec: config.writes.pendingTtlSec,
        next_step: "Présentez ce récapitulatif à l'utilisateur, puis appelez glpi_confirm_action(pending_id) après son accord.",
      });
    },
  });

  addTool("write", {
    name: "glpi_add_followup_plan",
    description:
      "PRÉPARE l'ajout d'un suivi public ou d'une note privée sur un ticket GLPI. Par défaut, is_private suit GLPI_DEFAULT_FOLLOWUP_PRIVATE.",
    parameters: z.object({
      ticket_id: z.number().int().positive(),
      content: z.string().min(1),
      is_private: z.boolean().optional().describe("Note interne invisible du demandeur si true"),
    }),
    execute: async ({ ticket_id, content, is_private }, ctx) => {
      assertWritable(config);
      const { service, approval } = scopeOf(ctx);
      const priv = is_private ?? config.writes.defaultFollowupPrivate;
      const current = await service.getTicket(ticket_id);
      const detail = formatLines(describeFollowup(current, content, priv));
      const staged = approval.stage({
        kind: "ticket.followup",
        summary: `${priv ? "Ajouter une note privée" : "Ajouter un suivi"} au ticket #${ticket_id}`,
        detail,
        execute: () => service.addFollowup(ticket_id, content, priv),
      });
      return jsonText({
        status: "pending_confirmation",
        pending_id: staged.id,
        summary: staged.summary,
        detail: staged.detail,
        expires_in_sec: config.writes.pendingTtlSec,
        next_step: "Présentez ce récapitulatif à l'utilisateur, puis appelez glpi_confirm_action(pending_id) après son accord.",
      });
    },
  });

  addTool("write", {
    name: "glpi_add_task_plan",
    description:
      "PRÉPARE l'ajout d'une tâche (TicketTask) sur un ticket GLPI (contenu, état, technicien/groupe, durée, visibilité). Aucune écriture immédiate.",
    parameters: z.object({
      ticket_id: z.number().int().positive(),
      content: z.string().min(1).describe("Description de la tâche"),
      state: z
        .number()
        .int()
        .min(0)
        .max(2)
        .default(TaskState.TODO)
        .describe("0=Information, 1=À faire, 2=Fait"),
      is_private: z.boolean().optional().describe("Tâche privée si true"),
      actiontime: z.number().int().min(0).optional().describe("Durée en secondes"),
      users_id_tech: z.number().int().positive().optional().describe("ID du technicien assigné à la tâche"),
      groups_id_tech: z.number().int().positive().optional().describe("ID du groupe assigné à la tâche"),
      taskcategories_id: z.number().int().positive().optional().describe("ID de catégorie de tâche"),
    }),
    execute: async (a, ctx) => {
      assertWritable(config);
      const { service, approval } = scopeOf(ctx);
      const priv = a.is_private ?? config.writes.defaultFollowupPrivate;
      const current = await service.getTicket(a.ticket_id);
      const [techLabel, groupLabel] = await Promise.all([
        a.users_id_tech ? service.resolver.label("User", a.users_id_tech) : Promise.resolve(null),
        a.groups_id_tech ? service.resolver.label("Group", a.groups_id_tech) : Promise.resolve(null),
      ]);

      const fields: Record<string, unknown> = {
        content: a.content,
        state: a.state,
        is_private: priv ? 1 : 0,
      };
      if (a.actiontime !== undefined) fields["actiontime"] = a.actiontime;
      if (a.users_id_tech !== undefined) fields["users_id_tech"] = a.users_id_tech;
      if (a.groups_id_tech !== undefined) fields["groups_id_tech"] = a.groups_id_tech;
      if (a.taskcategories_id !== undefined) fields["taskcategories_id"] = a.taskcategories_id;

      const detail = formatLines(
        describeTask(current, {
          content: a.content,
          stateLabel: service.taskStateLabel(a.state),
          isPrivate: priv,
          actionTimeSec: a.actiontime,
          techLabel: a.users_id_tech ? `${techLabel ?? ""} (#${a.users_id_tech})`.trim() : null,
          groupLabel: a.groups_id_tech ? `${groupLabel ?? ""} (#${a.groups_id_tech})`.trim() : null,
        }),
      );
      const staged = approval.stage({
        kind: "ticket.task",
        summary: `Ajouter une tâche au ticket #${a.ticket_id}`,
        detail,
        execute: () => service.addTask(a.ticket_id, fields),
      });
      return jsonText({
        status: "pending_confirmation",
        pending_id: staged.id,
        summary: staged.summary,
        detail: staged.detail,
        expires_in_sec: config.writes.pendingTtlSec,
        next_step: "Présentez ce récapitulatif à l'utilisateur, puis appelez glpi_confirm_action(pending_id) après son accord.",
      });
    },
  });

  addTool("write", {
    name: "glpi_add_solution_plan",
    description:
      "PRÉPARE l'ajout d'une solution (ITILSolution) sur un ticket. Passe le ticket en Résolu (5), ou Clos (6) si close_ticket=true. Aucune écriture immédiate.",
    parameters: z.object({
      ticket_id: z.number().int().positive(),
      content: z.string().min(1),
      approval_status: z
        .number()
        .int()
        .min(2)
        .max(4)
        .default(SolutionApprovalStatus.WAITING)
        .describe("Statut d'approbation de la solution : 2=En attente (défaut), 3=Approuvée, 4=Refusée"),
      solutiontypes_id: z.number().int().positive().optional().describe("ID du type de solution"),
      close_ticket: z.boolean().default(false).describe("Clore immédiatement le ticket (statut 6) après ajout"),
    }),
    execute: async ({ ticket_id, content, approval_status, solutiontypes_id, close_ticket }, ctx) => {
      assertWritable(config);
      const { service, approval } = scopeOf(ctx);
      const current = await service.getTicket(ticket_id);
      const detail = formatLines(
        describeSolution(
          current,
          content,
          { approvalStatus: approval_status, closeTicket: close_ticket },
          service,
        ),
      );
      const staged = approval.stage({
        kind: "ticket.solution",
        summary: `Résoudre${close_ticket ? " et clore" : ""} le ticket #${ticket_id}`,
        detail,
        execute: () =>
          service.addSolution(ticket_id, content, {
            approvalStatus: approval_status as SolutionApprovalStatus,
            solutionTypeId: solutiontypes_id,
            closeTicket: close_ticket,
          }),
      });
      return jsonText({
        status: "pending_confirmation",
        pending_id: staged.id,
        summary: staged.summary,
        detail: staged.detail,
        expires_in_sec: config.writes.pendingTtlSec,
        next_step: "Présentez ce récapitulatif à l'utilisateur, puis appelez glpi_confirm_action(pending_id) après son accord.",
      });
    },
  });

  addTool("write", {
    name: "glpi_assign_ticket_plan",
    description:
      "PRÉPARE l'assignation d'utilisateurs et/ou de groupes à un ticket (rôle assignee, requester ou observer). Affiche les acteurs actuels → nouveaux avant confirmation.",
    parameters: z.object({
      ticket_id: z.number().int().positive(),
      users_id: z.array(z.number().int().positive()).optional(),
      groups_id: z.array(z.number().int().positive()).optional(),
      role: z.enum(["assignee", "requester", "observer"]).default("assignee"),
    }),
    execute: async ({ ticket_id, users_id, groups_id, role }, ctx) => {
      assertWritable(config);
      if ((!users_id || users_id.length === 0) && (!groups_id || groups_id.length === 0)) {
        throw new GlpiError(
          "INVALID_INPUT",
          "Fournissez au moins un identifiant dans users_id ou groups_id.",
        );
      }
      const { service, approval } = scopeOf(ctx);
      const type =
        role === "requester"
          ? TicketUserType.REQUESTER
          : role === "observer"
            ? TicketUserType.OBSERVER
            : TicketUserType.ASSIGNEE;
      const current = await service.getTicket(ticket_id);
      const labeler = await makeAssignmentLabeler(service, { users_id, groups_id });
      const { lines, summary } = describeAssignment(
        current,
        { users_id, groups_id, type },
        labeler,
      );
      const detail = formatLines(lines);
      const staged = approval.stage({
        kind: "ticket.assign",
        summary,
        detail,
        execute: async () => {
          const out: Record<string, unknown> = {};
          if (users_id?.length) out["users"] = await service.assignTicketUsers(ticket_id, users_id, type);
          if (groups_id?.length) out["groups"] = await service.assignTicketGroups(ticket_id, groups_id, type);
          return out;
        },
      });
      return jsonText({
        status: "pending_confirmation",
        pending_id: staged.id,
        summary: staged.summary,
        detail: staged.detail,
        expires_in_sec: config.writes.pendingTtlSec,
        next_step: "Présentez ce récapitulatif à l'utilisateur, puis appelez glpi_confirm_action(pending_id) après son accord.",
      });
    },
  });

  return registered;
}
