import { z } from "zod";
import type { FastMCP } from "fastmcp";
import {
  GlpiError,
  SolutionApprovalStatus,
  TaskState,
  TicketLinkType,
  TicketUserType,
  ValidationStatus,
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
import { diagnoseAppToken } from "./errors.js";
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
import {
  isEffectiveReadOnly,
  type McpAuthSession,
  type SessionScope,
} from "./scopes.js";

export interface ToolDeps {
  config: ResolvedConfig;
  service: GlpiService;
  approval: ApprovalStore;
  store: EventStore;
  resolveScope?: (session?: McpAuthSession) => Pick<SessionScope, "service" | "approval">;
  requireUserScope?: (session?: McpAuthSession) => Pick<SessionScope, "service" | "approval">;
}

const ASSET_ITEMTYPES = [
  "Computer",
  "Monitor",
  "NetworkEquipment",
  "Printer",
  "Phone",
  "Peripheral",
  "Software",
  "Rack",
  "Enclosure",
  "PDU",
  "Cluster",
  "Appliance",
] as const;

function jsonText(data: unknown): string {
  return JSON.stringify(data, null, 2);
}

function errorResult(payload: unknown) {
  return { content: [{ type: "text" as const, text: jsonText(payload) }], isError: true };
}

function formatError(err: unknown): ReturnType<typeof errorResult> {
  const appToken = diagnoseAppToken(err);
  if (appToken) {
    return errorResult(appToken);
  }
  if (err instanceof GlpiError) {
    return errorResult({
      error: err.code,
      status: err.status ?? null,
      message: err.message,
      details: err.detail ?? null,
    });
  }
  return errorResult({ error: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) });
}

function guard<TArgs, TCtx>(
  fn: (args: TArgs, ctx: TCtx) => Promise<unknown>,
): (args: TArgs, ctx: TCtx) => Promise<unknown> {
  return async (args, ctx) => {
    try {
      return await fn(args, ctx);
    } catch (e) {
      return formatError(e);
    }
  };
}

const PARAM_VALIDATION_MARKER = "__glpiaParamIssues";

type Issue = { message?: string; path?: ReadonlyArray<unknown> };

/**
 * Unifie le canal d'erreur : au lieu de laisser FastMCP rejeter la validation
 * de schéma en erreur JSON-RPC -32602 (que les agents confondent avec une
 * panne), on accepte l'appel et on renvoie l'erreur dans l'enveloppe métier
 * { error, message } avec isError: true. Le JSON Schema exposé dans tools/list
 * reste celui du schéma Zod d'origine.
 */
function unifyValidation<T extends z.ZodTypeAny>(schema: T): T {
  const original = (schema as unknown as { "~standard": { validate: (v: unknown) => Promise<{ value?: unknown; issues?: ReadonlyArray<Issue> }>; vendor?: string; version?: number } })["~standard"];
  Object.defineProperty(schema, "~standard", {
    configurable: true,
    enumerable: false,
    value: {
      version: 1,
      vendor: original.vendor,
      validate: async (input: unknown) => {
        const res = await original.validate(input);
        if (res.issues && res.issues.length > 0) {
          return { value: { [PARAM_VALIDATION_MARKER]: res.issues } };
        }
        return { value: res.value };
      },
    },
  });
  return schema;
}

function formatIssues(issues: ReadonlyArray<Issue>): string {
  return issues
    .map((i) => {
      const path = (i.path ?? []).map((p) => (typeof p === "object" && p !== null && "key" in p ? String((p as { key: unknown }).key) : String(p))).join(".");
      return path ? `${path}: ${i.message ?? "valeur invalide"}` : (i.message ?? "valeur invalide");
    })
    .join(" ; ");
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

function assertWritable(cfg: ResolvedConfig, session?: McpAuthSession): void {
  if (cfg.writes.readOnly) {
    throw new GlpiError(
      "READ_ONLY",
      "Serveur GLPIA configuré en lecture seule (GLPI_READONLY=true). Passez GLPI_READONLY=false pour activer les écritures.",
      403,
    );
  }
  if (session?.readOnly) {
    throw new GlpiError(
      "READ_ONLY",
      "Session MCP verrouillée en lecture seule par le frontend (X-GLPI-Readonly / ?readonly=true). Aucune écriture n'est autorisée.",
      403,
    );
  }
}

function roleToTicketUserType(role?: "assignee" | "requester" | "observer"): TicketUserType | undefined {
  if (!role) return undefined;
  if (role === "requester") return TicketUserType.REQUESTER;
  if (role === "observer") return TicketUserType.OBSERVER;
  return TicketUserType.ASSIGNEE;
}

function planResponse(
  staged: { id: string; summary: string; detail: string },
  pendingTtlSec: number,
): string {
  return jsonText({
    status: "pending_confirmation",
    pending_id: staged.id,
    summary: staged.summary,
    detail: staged.detail,
    expires_in_sec: pendingTtlSec,
    next_step:
      "Présentez ce récapitulatif à l'utilisateur, puis appelez glpi_confirm_action(pending_id) après son accord.",
  });
}

/**
 * Enregistre l'ensemble des outils MCP GLPIA (100 % des capacités de `@pablo/glpi-api`)
 * sur le serveur FastMCP, en respectant les filtres configurables (`MCP_ENABLED_TOOL_GROUPS`,
 * `MCP_DISABLED_TOOLS`, `GLPI_HIDE_WRITE_TOOLS_IN_READONLY`).
 * Retourne la liste des noms d'outils effectivement enregistrés.
 */
export function registerTools(server: FastMCP<McpAuthSession>, deps: ToolDeps): string[] {
  const {
    config,
    service: defaultService,
    approval: defaultApproval,
    store,
    resolveScope,
    requireUserScope,
  } = deps;

  const optionalScopeOf = (ctx?: { session?: McpAuthSession }): Pick<SessionScope, "service" | "approval"> =>
    resolveScope ? resolveScope(ctx?.session) : { service: defaultService, approval: defaultApproval };

  const userScopeOf = (ctx?: { session?: McpAuthSession }): Pick<SessionScope, "service" | "approval"> => {
    if (requireUserScope) return requireUserScope(ctx?.session);
    if (resolveScope) return resolveScope(ctx?.session);
    return { service: defaultService, approval: defaultApproval };
  };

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
      execute: (args: z.infer<TParams>, ctx: { session?: McpAuthSession }) => Promise<unknown>;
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
    unifyValidation(def.parameters);
    const guarded = guard(def.execute);
    const execute = async (args: z.infer<TParams>, ctx: { session?: McpAuthSession }) => {
      const issues = (args as unknown as Record<string, unknown> | undefined)?.[PARAM_VALIDATION_MARKER] as
        | ReadonlyArray<Issue>
        | undefined;
      if (issues) {
        return errorResult({
          error: "INVALID_INPUT",
          status: null,
          message: `Paramètres invalides pour ${def.name} : ${formatIssues(issues)}`,
          details: null,
        });
      }
      return guarded(args, ctx);
    };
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
      execute,
    });
  };

  const maxLimit = config.service.maxLimit;
  const defaultLimit = config.service.defaultLimit;

  // ===================== LECTURE — DIAGNOSTIC & IDENTITÉ =====================

  addTool("read", {
    name: "glpi_get_instance_info",
    description:
      "Identifie l'instance GLPI connectée (URL, version, utilisateur/profil actif, compteurs, mode lecture seule effectif) ainsi que la configuration active du serveur MCP (sans aucun secret). Fonctionne même avant saisie d'un user_token.",
    parameters: z.object({}),
    execute: async (_args, ctx) => {
      const info = await optionalScopeOf(ctx).service.getInstanceInfo();
      return jsonText({
        ...info,
        effective_read_only: isEffectiveReadOnly(config, ctx.session),
        session_read_only_override: Boolean(ctx.session?.readOnly),
        user_token_present: Boolean(ctx.session?.glpiUserToken),
        mcp_config: publicConfigView(config),
      });
    },
  });

  addTool("read", {
    name: "glpi_whoami",
    description:
      "Retourne l'identité de l'utilisateur GLPI authentifié par le user_token courant (user_id, login, nom complet, profil actif, profils disponibles, entités actives et accessibles).",
    parameters: z.object({}),
    execute: async (_args, ctx) => {
      const me = await userScopeOf(ctx).service.whoami();
      const readonlyServer = config.writes.readOnly;
      const readonlySession = Boolean(ctx?.session?.readOnly);
      return jsonText({
        ...me,
        can_write: !readonlyServer && !readonlySession,
        readonly: readonlyServer || readonlySession,
        readonly_source: readonlyServer ? "server" : readonlySession ? "session" : null,
        write_entity: me.default_entity ?? null,
      });
    },
  });

  // ===================== LECTURE — TICKETS =====================

  addTool("read", {
    name: "glpi_search_tickets",
    description:
      "Recherche des tickets GLPI et renvoie une liste normalisée avec champs nommés et libellés humains. Supporte le raccourci multi-utilisateur `mine` (requester/assignee/observer/any), les filtres multiples (statuts/types par code, nom ou groupe open/closed), dates (`date_from`/`date_to` = date de création, `date_since` = dernière modification), entité, catégorie et critères avancés. La réponse porte `count`, `total` (nombre total correspondant) et `has_more` ; pour une vue de liste, `compact=true` réduit fortement la taille (id, titre, statut, demandeur, date), et `offset` pagine.",
    parameters: z.object({
      query: z.string().optional().describe("Texte recherché (voir query_in pour la portée)"),
      query_in: z
        .enum(["title", "description", "both"])
        .default("title")
        .describe("Portée de query : title (défaut), description, ou both (OR titre/description)"),
      scope: z
        .enum(["app"])
        .optional()
        .describe("Périmètre applicatif : app = restreint à la catégorie ITIL configurée (GLPI_DEFAULT_CATEGORY_ID)"),
      mine: z
        .enum(["requester", "assignee", "observer", "any"])
        .optional()
        .describe("Filtre automatiquement sur les tickets de l'utilisateur courant selon son rôle ; any = tous rôles confondus (OR)"),
      statuses: z
        .array(z.union([z.number().int().min(1).max(6), z.string()]))
        .optional()
        .describe("Statuts GLPI : 1/new, 2/assigned, 3/processing, 4/waiting, 5/solved, 6/closed ; alias open (1-4) et closed (5-6) acceptés"),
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
      observer_user_id: z.number().int().positive().optional().describe("ID de l'observateur"),
      category_id: z.number().int().positive().optional().describe("ID de catégorie ITIL (inclut les sous-catégories)"),
      entity_id: z.number().int().min(0).optional().describe("ID d'entité GLPI (0 = Entité racine, inclut les sous-entités)"),
      date_from: z.string().optional().describe("Date d'ouverture minimale (ISO ou YYYY-MM-DD HH:MM:SS)"),
      date_to: z.string().optional().describe("Date d'ouverture maximale (ISO ou YYYY-MM-DD HH:MM:SS)"),
      date_since: z.string().optional().describe("Modifiés après cette date (ISO ou YYYY-MM-DD HH:MM:SS)"),
      sort: z.string().optional().describe("Champ de tri (ex. id, date, date_mod, priority, status)"),
      order: z.enum(["ASC", "DESC"]).default("DESC").describe("Sens du tri"),
      limit: z.number().int().min(1).max(maxLimit).default(defaultLimit),
      offset: z.number().int().min(0).default(0).describe("Décalage de pagination (tickets à ignorer avant `limit`)"),
      enrich: z
        .boolean()
        .default(true)
        .describe("Résout les ids en libellés humains ; false = refs en `#id` (moins d'appels GLPI)"),
      compact: z
        .boolean()
        .default(false)
        .describe("Sortie compacte : une entrée par ticket (id, titre, statut, demandeur, date_mod) pour économiser des tokens"),
      include_content: z
        .boolean()
        .default(false)
        .describe("Ajoute la description de chaque ticket dans la liste (à réserver à compact=false) : évite N appels glpi_get_ticket"),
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
        .describe("Critères de recherche GLPI avancés complémentaires (voir glpi_get_search_fields)"),
    }),
    execute: async (a, ctx) => {
      if (a.compact && a.include_content) {
        throw new GlpiError(
          "INVALID_INPUT",
          "include_content=true est incompatible avec compact=true : demander l'un ou l'autre.",
        );
      }
      const dateRe = /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2})?)?$/;
      for (const [field, value] of [
        ["date_from", a.date_from],
        ["date_to", a.date_to],
        ["date_since", a.date_since],
      ] as const) {
        if (value !== undefined && !dateRe.test(value) && Number.isNaN(Date.parse(value))) {
          throw new GlpiError("INVALID_INPUT", `Date invalide pour ${field} : "${value}" (attendu ISO ou YYYY-MM-DD HH:MM:SS)`);
        }
      }
      const statusAliases = new Set(["open", "ouvert", "ouverts", "ouvertes", "closed", "clos", "close", "cloture", "clotures", "ferme", "fermes"]);
      for (const st of a.statuses ?? []) {
        if (typeof st === "string" && statusAliases.has(st.trim().toLowerCase())) continue;
        if (parseStatusValue(st) === null) {
          throw new GlpiError(
            "INVALID_INPUT",
            `Statut GLPI invalide dans statuses : "${String(st)}" (codes 1-6, noms, ou open/closed)`,
          );
        }
      }
      for (const tp of a.types ?? []) {
        if (parseTypeValue(tp) === null) {
          throw new GlpiError("INVALID_INPUT", `Type GLPI invalide dans types : "${String(tp)}"`);
        }
      }
      let categoryId = a.category_id;
      if (a.scope === "app") {
        const cid = config.service.defaultCategoryId;
        if (cid === null) {
          throw new GlpiError(
            "INVALID_INPUT",
            "Périmètre app non configuré : renseigner GLPI_DEFAULT_CATEGORY_ID (ID de la catégorie ITIL applicative) puis redémarrer.",
          );
        }
        if (categoryId !== undefined && categoryId !== cid) {
          throw new GlpiError(
            "INVALID_INPUT",
            `scope=app impose category_id=${cid} (demandé : ${categoryId}).`,
          );
        }
        categoryId = cid;
      }
      const svc = userScopeOf(ctx).service;
      const page = await svc.searchTicketsPage({
        query: a.query,
        queryIn: a.query_in,
        mine: a.mine,
        statuses: a.statuses,
        types: a.types,
        priorities: a.priorities,
        urgencies: a.urgencies,
        impacts: a.impacts,
        assignedToUserId: a.assigned_to_user_id,
        assignedToGroupId: a.assigned_to_group_id,
        requesterUserId: a.requester_user_id,
        observerUserId: a.observer_user_id,
        categoryId,
        entityId: a.entity_id,
        dateFrom: a.date_from,
        dateTo: a.date_to,
        dateSince: a.date_since,
        sort: a.sort,
        order: a.order,
        limit: a.limit,
        offset: a.offset,
        enrich: a.enrich,
        criteria: a.criteria,
      });
      let tickets: unknown[] = page.tickets;
      if (a.include_content && !a.compact) {
        tickets = await Promise.all(
          page.tickets.map(async (t) => ({ ...t, content: (await svc.getTicket(t.id)).content })),
        );
      }
      if (a.compact) {
        tickets = page.tickets.map((t) => ({
          id: t.id,
          title: t.title,
          status: t.status?.label ?? null,
          requester: t.requesters[0]?.name ?? null,
          updated_at: t.updated_at,
        }));
      }
      return jsonText({
        count: tickets.length,
        total: page.totalcount,
        has_more: page.has_more,
        tickets,
      });
    },
  });

  addTool("read", {
    name: "glpi_get_ticket",
    description:
      "Récupère la fiche complète et normalisée d'un ticket GLPI : titre, description en texte clair, statut/type/priorité/urgence/impact avec libellés, catégorie, entité, lieu, demandeurs, techniciens, observateurs, groupes et dates clés.",
    parameters: z.object({ ticket_id: z.number().int().positive() }),
    execute: async ({ ticket_id }, ctx) => jsonText(await userScopeOf(ctx).service.getTicket(ticket_id)),
  });

  addTool("read", {
    name: "glpi_get_ticket_timeline",
    description:
      "Retourne la timeline chronologique unifiée d'un ticket (suivis publics et privés, tâches, solutions, documents et validations) avec auteurs résolus et texte lisible.",
    parameters: z.object({ ticket_id: z.number().int().positive() }),
    execute: async ({ ticket_id }, ctx) => {
      const items = await userScopeOf(ctx).service.getTimeline(ticket_id);
      return jsonText({ ticket_id, count: items.length, timeline: items });
    },
  });

  addTool("read", {
    name: "glpi_get_ticket_followups",
    description: "Liste les suivis et notes privées d'un ticket GLPI avec auteurs, visibilité et texte nettoyé.",
    parameters: z.object({ ticket_id: z.number().int().positive() }),
    execute: async ({ ticket_id }, ctx) => {
      const followups = await userScopeOf(ctx).service.getFollowups(ticket_id);
      return jsonText({ ticket_id, count: followups.length, followups });
    },
  });

  addTool("read", {
    name: "glpi_get_ticket_tasks",
    description: "Liste les tâches d'un ticket GLPI (état lisible, technicien/groupe assigné, durée, dates et contenu).",
    parameters: z.object({ ticket_id: z.number().int().positive() }),
    execute: async ({ ticket_id }, ctx) => {
      const tasks = await userScopeOf(ctx).service.getTasks(ticket_id);
      return jsonText({ ticket_id, count: tasks.length, tasks });
    },
  });

  addTool("read", {
    name: "glpi_get_ticket_solutions",
    description: "Liste les solutions proposées/approuvées d'un ticket GLPI (auteur, approbateur, statut d'approbation et contenu).",
    parameters: z.object({ ticket_id: z.number().int().positive() }),
    execute: async ({ ticket_id }, ctx) => {
      const solutions = await userScopeOf(ctx).service.getSolutions(ticket_id);
      return jsonText({ ticket_id, count: solutions.length, solutions });
    },
  });

  addTool("read", {
    name: "glpi_get_ticket_documents",
    description: "Liste les documents et pièces jointes liés à un ticket GLPI (nom, fichier, type MIME, date, auteur).",
    parameters: z.object({ ticket_id: z.number().int().positive() }),
    execute: async ({ ticket_id }, ctx) => {
      const documents = await userScopeOf(ctx).service.getDocuments(ticket_id);
      return jsonText({ ticket_id, count: documents.length, documents });
    },
  });

  addTool("read", {
    name: "glpi_get_ticket_validations",
    description: "Liste les demandes d'approbation / validation d'un ticket GLPI (demandeur, valideur, statut et commentaires).",
    parameters: z.object({ ticket_id: z.number().int().positive() }),
    execute: async ({ ticket_id }, ctx) => {
      const validations = await userScopeOf(ctx).service.getValidations(ticket_id);
      return jsonText({ ticket_id, count: validations.length, validations });
    },
  });

  addTool("read", {
    name: "glpi_get_ticket_history",
    description:
      "Historique d'audit d'un ticket GLPI avec action décodée (Création, Modification de champ...), nom de champ résolu et valeurs avant/après annotées.",
    parameters: z.object({ ticket_id: z.number().int().positive() }),
    execute: async ({ ticket_id }, ctx) => {
      const history = await userScopeOf(ctx).service.getHistory(ticket_id);
      return jsonText({ ticket_id, count: history.length, history });
    },
  });

  addTool("read", {
    name: "glpi_get_ticket_linked_items",
    description:
      "Liste les matériels et actifs GLPI associés à un ticket (Item_Ticket : ordinateurs, imprimantes, écrans, équipements réseau...) avec nom, numéro de série et numéro d'inventaire.",
    parameters: z.object({ ticket_id: z.number().int().positive() }),
    execute: async ({ ticket_id }, ctx) => {
      const items = await userScopeOf(ctx).service.getTicketLinkedItems(ticket_id);
      return jsonText({ ticket_id, count: items.length, items });
    },
  });

  addTool("read", {
    name: "glpi_get_ticket_links",
    description:
      "Liste les tickets liés à un ticket GLPI (Ticket_Ticket : Lié à, Doublon de, Fils de, Parent de) avec le titre et le statut du ticket cible.",
    parameters: z.object({ ticket_id: z.number().int().positive() }),
    execute: async ({ ticket_id }, ctx) => {
      const links = await userScopeOf(ctx).service.getTicketLinks(ticket_id);
      return jsonText({ ticket_id, count: links.length, links });
    },
  });

  // ===================== LECTURE — BASE DE CONNAISSANCES, PROBLÈMES & CHANGEMENTS =====================

  addTool("read", {
    name: "glpi_search_knowbase",
    description:
      "Recherche dans la base de connaissances GLPI (KnowbaseItem) par sujet ou contenu, avec option FAQ uniquement.",
    parameters: z.object({
      query: z.string().optional().describe("Texte recherché dans le sujet ou le contenu de l'article"),
      faq_only: z.boolean().default(false).describe("Restreindre aux articles marqués FAQ"),
      limit: z.number().int().min(1).max(maxLimit).default(defaultLimit),
    }),
    execute: async ({ query, faq_only, limit }, ctx) => {
      const articles = await userScopeOf(ctx).service.searchKnowbase({
        query,
        faqOnly: faq_only,
        limit,
      });
      return jsonText({ count: articles.length, articles });
    },
  });

  addTool("read", {
    name: "glpi_get_knowbase_item",
    description:
      "Récupère un article complet de la base de connaissances GLPI (sujet, réponse nettoyée sans HTML, FAQ, vues, auteur).",
    parameters: z.object({ knowbase_item_id: z.number().int().positive() }),
    execute: async ({ knowbase_item_id }, ctx) =>
      jsonText(await userScopeOf(ctx).service.getKnowbaseItem(knowbase_item_id)),
  });

  addTool("read", {
    name: "glpi_search_problems",
    description:
      "Recherche des Problèmes ITIL GLPI (Problem) par titre, statut, priorité, urgence, impact, entité ou plage de dates.",
    parameters: z.object({
      query: z.string().optional().describe("Texte recherché dans le titre du problème"),
      statuses: z.array(z.union([z.number().int().min(1).max(8), z.string()])).optional(),
      priorities: z.array(z.number().int().min(1).max(6)).optional(),
      urgencies: z.array(z.number().int().min(1).max(6)).optional(),
      impacts: z.array(z.number().int().min(1).max(6)).optional(),
      entity_id: z.number().int().min(0).optional(),
      date_from: z.string().optional(),
      date_to: z.string().optional(),
      sort: z.string().optional(),
      order: z.enum(["ASC", "DESC"]).default("DESC"),
      limit: z.number().int().min(1).max(maxLimit).default(defaultLimit),
    }),
    execute: async (a, ctx) => {
      const problems = await userScopeOf(ctx).service.searchProblems({
        query: a.query,
        statuses: a.statuses,
        priorities: a.priorities,
        urgencies: a.urgencies,
        impacts: a.impacts,
        entityId: a.entity_id,
        dateFrom: a.date_from,
        dateTo: a.date_to,
        sort: a.sort,
        order: a.order,
        limit: a.limit,
      });
      return jsonText({ count: problems.length, problems });
    },
  });

  addTool("read", {
    name: "glpi_get_problem",
    description:
      "Fiche complète d'un Problème ITIL GLPI (description, impacts, causes, symptômes, statut, priorité, entité, catégorie).",
    parameters: z.object({ problem_id: z.number().int().positive() }),
    execute: async ({ problem_id }, ctx) => jsonText(await userScopeOf(ctx).service.getProblem(problem_id)),
  });

  addTool("read", {
    name: "glpi_search_changes",
    description:
      "Recherche des Changements ITIL GLPI (Change) par titre, statut, priorité, urgence, impact, entité ou plage de dates.",
    parameters: z.object({
      query: z.string().optional().describe("Texte recherché dans le titre du changement"),
      statuses: z.array(z.union([z.number().int().min(1).max(14), z.string()])).optional(),
      priorities: z.array(z.number().int().min(1).max(6)).optional(),
      urgencies: z.array(z.number().int().min(1).max(6)).optional(),
      impacts: z.array(z.number().int().min(1).max(6)).optional(),
      entity_id: z.number().int().min(0).optional(),
      date_from: z.string().optional(),
      date_to: z.string().optional(),
      sort: z.string().optional(),
      order: z.enum(["ASC", "DESC"]).default("DESC"),
      limit: z.number().int().min(1).max(maxLimit).default(defaultLimit),
    }),
    execute: async (a, ctx) => {
      const changes = await userScopeOf(ctx).service.searchChanges({
        query: a.query,
        statuses: a.statuses,
        priorities: a.priorities,
        urgencies: a.urgencies,
        impacts: a.impacts,
        entityId: a.entity_id,
        dateFrom: a.date_from,
        dateTo: a.date_to,
        sort: a.sort,
        order: a.order,
        limit: a.limit,
      });
      return jsonText({ count: changes.length, changes });
    },
  });

  addTool("read", {
    name: "glpi_get_change",
    description:
      "Fiche complète d'un Changement ITIL GLPI (description, plan de déploiement, plan de retour arrière, impacts, validation, statut).",
    parameters: z.object({ change_id: z.number().int().positive() }),
    execute: async ({ change_id }, ctx) => jsonText(await userScopeOf(ctx).service.getChange(change_id)),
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
      const users = await userScopeOf(ctx).service.searchUsers(query, limit);
      return jsonText({ count: users.length, users });
    },
  });

  addTool("read", {
    name: "glpi_get_user",
    description:
      "Fiche utilisateur GLPI normalisée : identité, emails, téléphones, mode d'authentification lisible, annuaire LDAP, profil/entité/lieu par défaut.",
    parameters: z.object({ user_id: z.number().int().positive() }),
    execute: async ({ user_id }, ctx) => jsonText(await userScopeOf(ctx).service.getUser(user_id)),
  });

  addTool("read", {
    name: "glpi_search_groups",
    description: "Recherche des groupes GLPI par nom ou nom complet, avec rôles (demandeur, assigné, observateur).",
    parameters: z.object({
      query: z.string().optional(),
      limit: z.number().int().min(1).max(maxLimit).default(defaultLimit),
    }),
    execute: async ({ query, limit }, ctx) => {
      const groups = await userScopeOf(ctx).service.searchGroups(query, limit);
      return jsonText({ count: groups.length, groups });
    },
  });

  addTool("read", {
    name: "glpi_get_group",
    description: "Fiche détaillée d'un groupe GLPI (nom complet, entité, groupe parent, rôles demandeur/assigné/observateur/superviseur).",
    parameters: z.object({ group_id: z.number().int().positive() }),
    execute: async ({ group_id }, ctx) => jsonText(await userScopeOf(ctx).service.getGroup(group_id)),
  });

  addTool("read", {
    name: "glpi_search_entities",
    description: "Recherche des entités GLPI (avec IDs garantis, y compris 0 pour l'Entité racine).",
    parameters: z.object({
      query: z.string().optional(),
      limit: z.number().int().min(1).max(maxLimit).default(defaultLimit),
    }),
    execute: async ({ query, limit }, ctx) => {
      const entities = await userScopeOf(ctx).service.searchEntities(query, limit);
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
      const categories = await userScopeOf(ctx).service.searchCategories(query, limit);
      return jsonText({ count: categories.length, categories });
    },
  });

  addTool("read", {
    name: "glpi_search_locations",
    description: "Recherche des lieux / sites GLPI (nom complet, bâtiment, pièce, ville, code postal, entité).",
    parameters: z.object({
      query: z.string().optional(),
      limit: z.number().int().min(1).max(maxLimit).default(defaultLimit),
    }),
    execute: async ({ query, limit }, ctx) => {
      const locations = await userScopeOf(ctx).service.searchLocations(query, limit);
      return jsonText({ count: locations.length, locations });
    },
  });

  addTool("read", {
    name: "glpi_search_suppliers",
    description: "Recherche des fournisseurs / prestataires GLPI (nom, type de tiers, email, téléphone, site web, ville).",
    parameters: z.object({
      query: z.string().optional(),
      limit: z.number().int().min(1).max(maxLimit).default(defaultLimit),
    }),
    execute: async ({ query, limit }, ctx) => {
      const suppliers = await userScopeOf(ctx).service.searchSuppliers(query, limit);
      return jsonText({ count: suppliers.length, suppliers });
    },
  });

  addTool("read", {
    name: "glpi_search_contracts",
    description: "Recherche des contrats / garanties GLPI (nom, numéro, type, date de début, durée en mois, entité).",
    parameters: z.object({
      query: z.string().optional(),
      limit: z.number().int().min(1).max(maxLimit).default(defaultLimit),
    }),
    execute: async ({ query, limit }, ctx) => {
      const contracts = await userScopeOf(ctx).service.searchContracts(query, limit);
      return jsonText({ count: contracts.length, contracts });
    },
  });

  addTool("read", {
    name: "glpi_search_assets",
    description:
      "Recherche du matériel dans le parc GLPI (Computer, Monitor, NetworkEquipment, Printer, Phone, Peripheral, Software, Rack, Enclosure, PDU, Cluster, Appliance) par nom, numéro de série ou numéro d'inventaire.",
    parameters: z.object({
      itemtype: z.enum(ASSET_ITEMTYPES).default("Computer"),
      query: z.string().optional().describe("Nom, numéro de série ou numéro d'inventaire"),
      limit: z.number().int().min(1).max(maxLimit).default(defaultLimit),
    }),
    execute: async ({ itemtype, query, limit }, ctx) => {
      const assets = await userScopeOf(ctx).service.searchAssets(itemtype, query, limit);
      return jsonText({ itemtype, count: assets.length, assets });
    },
  });

  addTool("read", {
    name: "glpi_get_asset",
    description:
      "Fiche détaillée normalisée pour tout type d'actif du parc GLPI (Computer, Monitor, NetworkEquipment, Printer, Phone, Peripheral, Software, Rack, Enclosure, PDU, Cluster, Appliance) avec statut, type, fabricant, modèle, utilisateur, technicien, groupes, lieu et entité.",
    parameters: z.object({
      itemtype: z.enum(ASSET_ITEMTYPES),
      asset_id: z.number().int().positive(),
    }),
    execute: async ({ itemtype, asset_id }, ctx) =>
      jsonText(await userScopeOf(ctx).service.getAsset(itemtype, asset_id)),
  });

  addTool("read", {
    name: "glpi_get_computer",
    description: "Fiche détaillée d'un poste informatique (Computer) avec statut, type, fabricant, modèle, utilisateur, lieu, entité, réseau et dates d'inventaire résolus.",
    parameters: z.object({ computer_id: z.number().int().positive() }),
    execute: async ({ computer_id }, ctx) => jsonText(await userScopeOf(ctx).service.getComputer(computer_id)),
  });

  addTool("read", {
    name: "glpi_get_computer_software",
    description: "Liste les logiciels et versions installés sur un poste informatique GLPI (Item_SoftwareVersion).",
    parameters: z.object({
      computer_id: z.number().int().positive(),
      limit: z.number().int().min(1).max(maxLimit).default(defaultLimit),
    }),
    execute: async ({ computer_id, limit }, ctx) => {
      const software = await userScopeOf(ctx).service.getComputerSoftware(computer_id, limit);
      return jsonText({ computer_id, count: software.length, software });
    },
  });

  addTool("read", {
    name: "glpi_get_asset_info",
    description:
      "Fiche synthétique complète d'un poste GLPI à partir d'un numéro de série, numéro d'inventaire ou nom : poste normalisé, utilisateur principal, périphériques liés (écrans, imprimantes, périphériques) et consommables associés.",
    parameters: z.object({
      query: z.string().min(1).describe("Numéro de série, numéro d'inventaire ou nom du poste"),
    }),
    execute: async ({ query }, ctx) => jsonText(await userScopeOf(ctx).service.getAssetInfo(query)),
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
      jsonText(await userScopeOf(ctx).service.getUserConsumables(user_id, { includeDevices: include_devices })),
  });

  addTool("read", {
    name: "glpi_get_search_fields",
    description:
      "Liste les champs de recherche disponibles (id, nom, field, uid, datatype) sur n'importe quel itemtype GLPI (ex. Ticket, Computer, User, Problem, Change, KnowbaseItem, Contract) afin de construire des critères avancés.",
    parameters: z.object({
      itemtype: z.string().min(1).describe("Type d'objet GLPI (ex. Ticket, Computer, User, Problem, Change)"),
      query: z.string().optional().describe("Filtre optionnel sur le nom ou le champ"),
      compact: z
        .boolean()
        .default(false)
        .describe("Sortie réduite : {id, name, field} seulement (utile pour parcourir les champs sans récupérer table/uid/datatype)"),
      limit: z.number().int().min(1).max(maxLimit).default(50),
    }),
    execute: async ({ itemtype, query, compact, limit }, ctx) => {
      const fields = await userScopeOf(ctx).service.getSearchOptions(itemtype, query, limit);
      const out = compact ? fields.map((f) => ({ id: f.id, name: f.name, field: f.field })) : fields;
      return jsonText({ itemtype, count: out.length, fields: out });
    },
  });

  // ===================== ÉVÉNEMENTS =====================

  addTool("events", {
    name: "glpi_events_pending",
    readOnly: true,
    description:
      "Liste les événements GLPI enregistrés en attente de consommation. Alimenté par le collecteur de polling qui interroge GLPI toutes les GLPI_EVENT_POLL_INTERVAL secondes (désactivé si 0, cas par défaut : la liste reste vide). Flux optionnel pour suivre les tickets modifiés sans relancer une recherche ; la lecture directe des tickets n'en dépend pas.",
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
    description: "Marque une liste d'IDs d'événements comme consommés afin qu'ils ne soient plus reproposés par glpi_events_pending. Sans objet tant que le collecteur de polling n'est pas activé (GLPI_EVENT_POLL_INTERVAL > 0).",
    parameters: z.object({ ids: z.array(z.number().int().positive()).min(1) }),
    execute: async ({ ids }) => jsonText({ consumed: store.markConsumed(ids) }),
  });

  // ===================== APPROBATION (2 TEMPS) =====================

  addTool("approval", {
    name: "glpi_pending_actions",
    readOnly: true,
    description: "Liste les actions d'écriture GLPI préparées et en attente de confirmation humaine pour la session courante.",
    parameters: z.object({}),
    execute: async (_args, ctx) => {
      const pending = optionalScopeOf(ctx).approval.list();
      return jsonText({ count: pending.length, pending });
    },
  });

  addTool("approval", {
    name: "glpi_cancel_action",
    description: "Annule une action d'écriture en attente (sans aucun appel vers GLPI).",
    parameters: z.object({ pending_id: z.string().uuid() }),
    execute: async ({ pending_id }, ctx) =>
      jsonText({ ...optionalScopeOf(ctx).approval.cancelWithReason(pending_id), pending_id }),
  });

  addTool("approval", {
    name: "glpi_confirm_action",
    description:
      "Exécute réellement une action d'écriture préparée par un outil *_plan. À N'APPELER QU'APRÈS confirmation explicite de l'utilisateur sur le récapitulatif. `pending_ids` permet de confirmer plusieurs actions déjà en attente en un appel (aucun plan implicite).",
    parameters: z.object({
      pending_id: z.string().uuid().optional(),
      pending_ids: z.array(z.string().uuid()).min(1).optional(),
      verbose: z
        .boolean()
        .default(false)
        .describe("Inclure le détail complet (récapitulatif) de chaque action dans la réponse ; false = résumé compact (pending_id, kind, summary, ok, glpi_result), pour un ou plusieurs pending_ids"),
    }),
    execute: async ({ pending_id, pending_ids, verbose }, ctx) => {
      assertWritable(config, ctx.session);
      if (pending_id && pending_ids) {
        throw new GlpiError("INVALID_INPUT", "Fournir pending_id OU pending_ids, pas les deux.");
      }
      const ids = [...(pending_id ? [pending_id] : []), ...(pending_ids ?? [])];
      if (ids.length === 0) throw new GlpiError("INVALID_INPUT", "Fournir pending_id ou pending_ids.");
      if (ids.length === 1) {
        const res = await userScopeOf(ctx).approval.confirm(ids[0]!);
        return jsonText(
          verbose
            ? { executed: true, action: res.action, glpi_result: res.result }
            : {
                executed: true,
                pending_id: res.action.id,
                kind: res.action.kind,
                summary: res.action.summary,
                ok: true,
                glpi_result: res.result,
              },
        );
      }
      const results = await userScopeOf(ctx).approval.confirmMany(ids);
      return jsonText({
        executed: results.every((r) => r.ok),
        count: results.length,
        results: results.map((r) =>
          verbose
            ? r
            : {
                pending_id: r.pending_id,
                kind: r.action?.kind ?? null,
                summary: r.action?.summary ?? null,
                ok: r.ok,
                ...(r.ok ? { glpi_result: r.result } : { error: r.error }),
              },
        ),
      });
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
      preset: z
        .enum(["app"])
        .optional()
        .describe("Préréglage : app = incident, priorité normale, entité racine (0), catégorie par défaut si configurée. Les champs explicites restent prioritaires ; le récap affiche les valeurs prises par défaut."),
      requester_query: z
        .string()
        .min(1)
        .optional()
        .describe("Nom ou login de la personne qui a signalé l'incident : résolu via la recherche d'utilisateurs GLPI et posé comme demandeur. Incompatible avec users_id_recipient."),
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
      assertWritable(config, ctx.session);
      const { service, approval } = userScopeOf(ctx);
      const applied: string[] = [];
      // Préréglage « app » : ne remplace jamais une valeur explicite.
      const presetDefaults =
        a.preset === "app" ? { type: 1, priority: 3, entities_id: 0 } : {};
      const typeCode = parseTypeValue(a.type) ?? presetDefaults.type ?? 1;
      const priority = a.priority ?? presetDefaults.priority ?? 3;
      const entitiesId = a.entities_id ?? presetDefaults.entities_id;
      if (a.preset && a.type === undefined) applied.push(`type=${service.typeLabel(typeCode)}`);
      if (a.preset && a.priority === undefined) applied.push(`priorité=${service.priorityLabel(priority)}`);
      if (a.preset && a.entities_id === undefined && entitiesId !== undefined) applied.push(`entité=#${entitiesId}`);
      if (a.preset === "app" && a.itilcategories_id === undefined && config.service.defaultCategoryId === null) {
        throw new GlpiError(
          "INVALID_INPUT",
          "Périmètre app non configuré : renseigner GLPI_DEFAULT_CATEGORY_ID (ID de la catégorie ITIL applicative) puis redémarrer, ou passer itilcategories_id explicitement.",
        );
      }
      const presetCategoryId =
        a.preset === "app" ? config.service.defaultCategoryId ?? undefined : undefined;
      const categoryId = a.itilcategories_id ?? presetCategoryId;
      if (a.preset && a.itilcategories_id === undefined) {
        applied.push(
          presetCategoryId !== undefined
            ? `catégorie=#${presetCategoryId} (GLPI_DEFAULT_CATEGORY_ID)`
            : "catégorie non définie (à fournir via itilcategories_id)",
        );
      }
      // Preset : demandeur = utilisateur courant si non précisé (évite un ticket sans demandeur).
      let recipientId = a.users_id_recipient;
      if (a.requester_query !== undefined) {
        if (a.users_id_recipient !== undefined) {
          throw new GlpiError(
            "INVALID_INPUT",
            "Fournir requester_query OU users_id_recipient, pas les deux.",
          );
        }
        const matches = await service.searchUsers(a.requester_query, 5);
        if (matches.length === 0) {
          throw new GlpiError(
            "INVALID_INPUT",
            `Aucun utilisateur GLPI trouvé pour requester_query="${a.requester_query}".`,
          );
        }
        if (matches.length > 1) {
          const list = matches
            .map((u) => {
              const m = u as unknown as Record<string, unknown>;
              return `#${String(m["id"] ?? m["user_id"] ?? "?")} ${String(m["name"] ?? m["login"] ?? m["full_name"] ?? "")}`.trim();
            })
            .join(", ");
          throw new GlpiError(
            "INVALID_INPUT",
            `requester_query="${a.requester_query}" correspond à plusieurs utilisateurs (${list}) : préciser le login exact ou passer users_id_recipient.`,
          );
        }
        const u = matches[0] as unknown as Record<string, unknown>;
        const uid = Number(u["id"] ?? u["user_id"]);
        if (!Number.isFinite(uid)) {
          throw new GlpiError("INVALID_INPUT", "Utilisateur trouvé sans identifiant exploitable.");
        }
        recipientId = uid;
      }
      if (a.preset && recipientId === undefined) {
        try {
          const me = (await service.whoami()).user_id;
          if (me !== null) {
            recipientId = me;
          }
        } catch {
          /* whoami indisponible : le ticket reste sans demandeur explicite */
        }
      }
      const fields: Record<string, unknown> = {
        name: a.name,
        content: a.content,
        type: typeCode,
        priority,
      };
      if (a.urgency !== undefined) fields["urgency"] = a.urgency;
      if (a.impact !== undefined) fields["impact"] = a.impact;
      if (categoryId !== undefined) fields["itilcategories_id"] = categoryId;
      if (recipientId !== undefined) {
        fields["users_id_recipient"] = recipientId;
        fields["users_id_requester"] = recipientId;
      }
      if (a.users_id_assign !== undefined) fields["users_id_assign"] = a.users_id_assign;
      if (a.groups_id_assign !== undefined) fields["groups_id_assign"] = a.groups_id_assign;
      if (entitiesId !== undefined) fields["entities_id"] = entitiesId;

      const labeler = await makeValueLabeler(service, fields);
      const lines = [
        { field: "Titre", from: "", to: a.name },
        { field: "Type", from: "", to: service.typeLabel(typeCode) },
        { field: "Priorité", from: "", to: service.priorityLabel(priority) },
        ...(applied.length > 0 ? [{ field: "Préréglage", from: "", to: applied.join(" ; ") }] : []),
        ...(a.urgency !== undefined ? [{ field: "Urgence", from: "", to: service.urgencyLabel(a.urgency) }] : []),
        ...(a.impact !== undefined ? [{ field: "Impact", from: "", to: service.impactLabel(a.impact) }] : []),
        ...(categoryId !== undefined
          ? [{ field: "Catégorie", from: "", to: labeler("itilcategories_id", categoryId) ?? `#${categoryId}` }]
          : []),
        ...(recipientId !== undefined
          ? [{ field: "Demandeur", from: "", to: labeler("users_id_recipient", recipientId) ?? `#${recipientId}` }]
          : []),
        ...(a.users_id_assign !== undefined
          ? [{ field: "Technicien", from: "", to: labeler("users_id_assign", a.users_id_assign) ?? `#${a.users_id_assign}` }]
          : []),
        ...(a.groups_id_assign !== undefined
          ? [{ field: "Groupe assigné", from: "", to: labeler("groups_id_assign", a.groups_id_assign) ?? `#${a.groups_id_assign}` }]
          : []),
        ...(entitiesId !== undefined
          ? [{ field: "Entité", from: "", to: labeler("entities_id", entitiesId) ?? `#${entitiesId}` }]
          : []),
        { field: "Description", from: "", to: a.content.slice(0, 200) },
      ];
      const staged = approval.stage({
        kind: "ticket.create",
        summary: `Créer le ticket « ${a.name} »`,
        detail: formatLines(lines),
        execute: () => service.createTicket(fields),
      });
      return planResponse(staged, config.writes.pendingTtlSec);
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
      assertWritable(config, ctx.session);
      const { service, approval } = userScopeOf(ctx);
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
      const { lines: rawLines, summary } = await describeTicketChange(service, current, updates, labeler);
      // Ne pas afficher les lignes sans changement (ex. catégorie identique).
      const lines = rawLines.filter((l) => !(l.from !== "" && l.from === l.to));
      const staged = approval.stage({
        kind: "ticket.update",
        summary,
        detail: formatLines(lines),
        execute: () => service.updateTicket(a.ticket_id, updates),
      });
      return planResponse(staged, config.writes.pendingTtlSec);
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
      assertWritable(config, ctx.session);
      const { service, approval } = userScopeOf(ctx);
      const priv = is_private ?? config.writes.defaultFollowupPrivate;
      const current = await service.getTicket(ticket_id);
      const staged = approval.stage({
        kind: "ticket.followup",
        summary: `${priv ? "Ajouter une note privée" : "Ajouter un suivi"} au ticket #${ticket_id}`,
        detail: formatLines(describeFollowup(current, content, priv)),
        execute: () => service.addFollowup(ticket_id, content, priv),
      });
      return planResponse(staged, config.writes.pendingTtlSec);
    },
  });

  addTool("write", {
    name: "glpi_update_followup_plan",
    description:
      "PRÉPARE la modification d'un suivi existant (ITILFollowup : contenu et/ou visibilité privée). Aucune écriture immédiate.",
    parameters: z.object({
      followup_id: z.number().int().positive(),
      content: z.string().min(1).optional(),
      is_private: z.boolean().optional(),
    }),
    execute: async ({ followup_id, content, is_private }, ctx) => {
      assertWritable(config, ctx.session);
      if (content === undefined && is_private === undefined) {
        throw new GlpiError("INVALID_INPUT", "Fournissez au moins content ou is_private.");
      }
      const { service, approval } = userScopeOf(ctx);
      const lines = [
        { field: "Suivi", from: "", to: `#${followup_id}` },
        ...(is_private !== undefined
          ? [{ field: "Visibilité", from: "", to: is_private ? "privée" : "publique" }]
          : []),
        ...(content !== undefined ? [{ field: "Contenu", from: "", to: `"${content.slice(0, 200)}"` }] : []),
      ];
      const staged = approval.stage({
        kind: "ticket.followup.update",
        summary: `Modifier le suivi #${followup_id}`,
        detail: formatLines(lines),
        execute: () => service.updateFollowup(followup_id, { content, is_private }),
      });
      return planResponse(staged, config.writes.pendingTtlSec);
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
      assertWritable(config, ctx.session);
      const { service, approval } = userScopeOf(ctx);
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

      const staged = approval.stage({
        kind: "ticket.task",
        summary: `Ajouter une tâche au ticket #${a.ticket_id}`,
        detail: formatLines(
          describeTask(current, {
            content: a.content,
            stateLabel: service.taskStateLabel(a.state),
            isPrivate: priv,
            actionTimeSec: a.actiontime,
            techLabel: a.users_id_tech ? `${techLabel ?? ""} (#${a.users_id_tech})`.trim() : null,
            groupLabel: a.groups_id_tech ? `${groupLabel ?? ""} (#${a.groups_id_tech})`.trim() : null,
          }),
        ),
        execute: () => service.addTask(a.ticket_id, fields),
      });
      return planResponse(staged, config.writes.pendingTtlSec);
    },
  });

  addTool("write", {
    name: "glpi_update_task_plan",
    description:
      "PRÉPARE la modification d'une tâche existante (TicketTask : passer à Fait, modifier contenu, durée, visibilité ou technicien/groupe assigné). Aucune écriture immédiate.",
    parameters: z.object({
      task_id: z.number().int().positive(),
      content: z.string().min(1).optional(),
      state: z.number().int().min(0).max(2).optional().describe("0=Information, 1=À faire, 2=Fait"),
      is_private: z.boolean().optional(),
      actiontime: z.number().int().min(0).optional().describe("Durée en secondes"),
      users_id_tech: z.number().int().positive().optional(),
      groups_id_tech: z.number().int().positive().optional(),
    }),
    execute: async (a, ctx) => {
      assertWritable(config, ctx.session);
      const fields: Record<string, unknown> = {};
      if (a.content !== undefined) fields["content"] = a.content;
      if (a.state !== undefined) fields["state"] = a.state;
      if (a.is_private !== undefined) fields["is_private"] = a.is_private ? 1 : 0;
      if (a.actiontime !== undefined) fields["actiontime"] = a.actiontime;
      if (a.users_id_tech !== undefined) fields["users_id_tech"] = a.users_id_tech;
      if (a.groups_id_tech !== undefined) fields["groups_id_tech"] = a.groups_id_tech;
      if (Object.keys(fields).length === 0) {
        throw new GlpiError("INVALID_INPUT", "Aucun champ à modifier fourni pour la tâche.");
      }

      const { service, approval } = userScopeOf(ctx);
      const labeler = await makeValueLabeler(service, fields);
      const lines = [
        { field: "Tâche", from: "", to: `#${a.task_id}` },
        ...(a.state !== undefined ? [{ field: "État", from: "", to: service.taskStateLabel(a.state) }] : []),
        ...(a.is_private !== undefined
          ? [{ field: "Visibilité", from: "", to: a.is_private ? "privée" : "publique" }]
          : []),
        ...(a.actiontime !== undefined ? [{ field: "Durée", from: "", to: `${a.actiontime}s` }] : []),
        ...(a.users_id_tech !== undefined
          ? [{ field: "Technicien", from: "", to: labeler("users_id_tech", a.users_id_tech) ?? `#${a.users_id_tech}` }]
          : []),
        ...(a.groups_id_tech !== undefined
          ? [{ field: "Groupe", from: "", to: labeler("groups_id_tech", a.groups_id_tech) ?? `#${a.groups_id_tech}` }]
          : []),
        ...(a.content !== undefined ? [{ field: "Contenu", from: "", to: `"${a.content.slice(0, 200)}"` }] : []),
      ];
      const staged = approval.stage({
        kind: "ticket.task.update",
        summary: `Modifier la tâche #${a.task_id}`,
        detail: formatLines(lines),
        execute: () => service.updateTask(a.task_id, fields),
      });
      return planResponse(staged, config.writes.pendingTtlSec);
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
      assertWritable(config, ctx.session);
      const { service, approval } = userScopeOf(ctx);
      const current = await service.getTicket(ticket_id);
      const staged = approval.stage({
        kind: "ticket.solution",
        summary: `Résoudre${close_ticket ? " et clore" : ""} le ticket #${ticket_id}`,
        detail: formatLines(
          describeSolution(
            current,
            content,
            { approvalStatus: approval_status, closeTicket: close_ticket },
            service,
          ),
        ),
        execute: () =>
          service.addSolution(ticket_id, content, {
            approvalStatus: approval_status as SolutionApprovalStatus,
            solutionTypeId: solutiontypes_id,
            closeTicket: close_ticket,
          }),
      });
      return planResponse(staged, config.writes.pendingTtlSec);
    },
  });

  addTool("write", {
    name: "glpi_resolve_ticket_plan",
    description:
      "PRÉPARE la résolution complète d'un ticket en UN SEUL plan : solution (obligatoire), statut cible (défaut résolu=5, surchargeable) et suivi optionnel. Une seule confirmation applique l'ensemble ; le résultat signale explicitement chaque effet réussi ou en échec.",
    parameters: z.object({
      ticket_id: z.number().int().positive(),
      solution: z.string().min(1).describe("Contenu de la solution (ITILSolution)"),
      status: z
        .union([z.number().int().min(1).max(6), z.string()])
        .optional()
        .describe("Statut cible après résolution (défaut 5/résolu ; 6/closed pour clore)"),
      followup: z.string().min(1).optional().describe("Suivi complémentaire ajouté avec la résolution"),
      is_private: z.boolean().optional().describe("Note privée pour le suivi (défaut GLPI_DEFAULT_FOLLOWUP_PRIVATE)"),
      approval_status: z
        .number()
        .int()
        .min(2)
        .max(4)
        .default(SolutionApprovalStatus.WAITING)
        .describe("Statut d'approbation de la solution : 2=En attente (défaut), 3=Approuvée, 4=Refusée"),
      solutiontypes_id: z.number().int().positive().optional().describe("ID du type de solution"),
    }),
    execute: async (a, ctx) => {
      assertWritable(config, ctx.session);
      const { service, approval } = userScopeOf(ctx);
      const targetStatus = a.status === undefined ? 5 : parseStatusValue(a.status);
      if (targetStatus === null) throw new GlpiError("INVALID_INPUT", `Statut GLPI invalide : ${String(a.status)}`);
      const current = await service.getTicket(a.ticket_id);
      if (current.status?.id === 6) {
        throw new GlpiError("INVALID_INPUT", `Le ticket #${a.ticket_id} est clos : le rouvrir (glpi_update_ticket_plan) avant de le résoudre.`);
      }
      const priv = a.is_private ?? config.writes.defaultFollowupPrivate;
      const lines = [
        ...describeSolution(
          current,
          a.solution,
          { approvalStatus: a.approval_status, closeTicket: targetStatus === 6 },
          service,
        ).filter((l) => l.field !== "Statut du ticket"),
        { field: "Statut du ticket", from: current.status?.label ?? "?", to: service.statusLabel(targetStatus) },
        ...(a.followup ? describeFollowup(current, a.followup, priv) : []),
      ];
      const staged = approval.stage({
        kind: "ticket.resolve",
        summary: `Résoudre le ticket #${a.ticket_id} (solution${a.followup ? " + suivi" : ""} → ${service.statusLabel(targetStatus)})`,
        detail: formatLines(lines),
        execute: async () => {
          const effects: Array<{ effect: string; ok: boolean; result?: unknown; error?: string }> = [];
          const run = async (effect: string, fn: () => Promise<unknown>) => {
            try {
              effects.push({ effect, ok: true, result: await fn() });
            } catch (err) {
              effects.push({ effect, ok: false, error: err instanceof Error ? err.message : String(err) });
            }
          };
          await run("solution", () =>
            service.addSolution(a.ticket_id, a.solution, {
              approvalStatus: a.approval_status as SolutionApprovalStatus,
              solutionTypeId: a.solutiontypes_id,
              closeTicket: targetStatus === 6,
            }),
          );
          if (a.followup) await run("suivi", () => service.addFollowup(a.ticket_id, a.followup!, priv));
          // addSolution positionne déjà 5 (résolu) ou 6 (clos) ; sinon on force le statut cible.
          if (targetStatus !== 5 && targetStatus !== 6) {
            await run("statut", () => service.updateTicket(a.ticket_id, { status: targetStatus }));
          }
          return { ok: effects.every((e) => e.ok), effects };
        },
      });
      return planResponse(staged, config.writes.pendingTtlSec);
    },
  });

  addTool("write", {
    name: "glpi_add_validation_plan",
    description:
      "PRÉPARE une demande de validation / approbation (TicketValidation) auprès d'un utilisateur GLPI sur un ticket. Aucune écriture immédiate.",
    parameters: z.object({
      ticket_id: z.number().int().positive(),
      validator_user_id: z.number().int().positive().describe("ID de l'utilisateur GLPI valideur"),
      comment: z.string().default("").describe("Commentaire de demande de validation"),
    }),
    execute: async ({ ticket_id, validator_user_id, comment }, ctx) => {
      assertWritable(config, ctx.session);
      const { service, approval } = userScopeOf(ctx);
      const [current, validatorName] = await Promise.all([
        service.getTicket(ticket_id),
        service.resolver.label("User", validator_user_id),
      ]);
      if (current.status?.id === 6) {
        throw new GlpiError(
          "INVALID_INPUT",
          `Le ticket #${ticket_id} est clos : le rouvrir (glpi_update_ticket_plan) avant de demander une validation.`,
        );
      }
      const lines = [
        { field: "Ticket", from: "", to: `#${current.id} — ${current.title}` },
        { field: "Valideur", from: "", to: validatorName ? `${validatorName} (#${validator_user_id})` : `#${validator_user_id}` },
        ...(comment ? [{ field: "Commentaire", from: "", to: `"${comment}"` }] : []),
      ];
      const staged = approval.stage({
        kind: "ticket.validation.add",
        summary: `Demander une validation sur le ticket #${ticket_id}`,
        detail: formatLines(lines),
        execute: () => service.addValidation(ticket_id, validator_user_id, comment),
      });
      return planResponse(staged, config.writes.pendingTtlSec);
    },
  });

  addTool("write", {
    name: "glpi_update_validation_plan",
    description:
      "PRÉPARE la réponse à une demande de validation (TicketValidation : 3=Accordée, 4=Refusée, 2=En attente). Aucune écriture immédiate.",
    parameters: z.object({
      validation_id: z.number().int().positive(),
      status: z
        .enum(["accepted", "refused", "waiting"])
        .describe("Décision : accepted (3), refused (4), waiting (2)"),
      comment: z.string().default("").describe("Commentaire de décision"),
    }),
    execute: async ({ validation_id, status, comment }, ctx) => {
      assertWritable(config, ctx.session);
      const { service, approval } = userScopeOf(ctx);
      const code =
        status === "accepted"
          ? ValidationStatus.ACCEPTED
          : status === "refused"
            ? ValidationStatus.REFUSED
            : ValidationStatus.WAITING;
      // GLPI (11 inclus) n'autorise que le valideur désigné à répondre : pour un
      // autre utilisateur, le PUT répond 200 sans rien modifier. On le dit au plan.
      const [validation, me] = await Promise.all([service.getValidation(validation_id), service.whoami()]);
      const validator = validation.validator;
      if (validator && me.user_id !== null && validator.id !== me.user_id) {
        throw new GlpiError(
          "INVALID_INPUT",
          `Seul le valideur désigné (#${validator.id} ${validator.name}) peut répondre à la validation #${validation_id}. Utilisateur courant : #${me.user_id} (${me.login}). GLPI ignorerait silencieusement la mise à jour.`,
        );
      }
      const lines = [
        { field: "Validation", from: "", to: `#${validation_id} — ticket #${validation.ticket_id}` },
        { field: "Valideur", from: "", to: validator ? `${validator.name} (#${validator.id})` : "non résolu" },
        { field: "Statut", from: validation.status?.label ?? "?", to: service.validationStatusLabel(code) },
        ...(comment ? [{ field: "Commentaire", from: "", to: `"${comment}"` }] : []),
      ];
      const staged = approval.stage({
        kind: "ticket.validation.update",
        summary: `Mettre à jour la validation #${validation_id} (${service.validationStatusLabel(code)})`,
        detail: formatLines(lines),
        execute: () => service.updateValidation(validation_id, code, comment),
      });
      return planResponse(staged, config.writes.pendingTtlSec);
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
      assertWritable(config, ctx.session);
      if ((!users_id || users_id.length === 0) && (!groups_id || groups_id.length === 0)) {
        throw new GlpiError(
          "INVALID_INPUT",
          "Fournissez au moins un identifiant dans users_id ou groups_id.",
        );
      }
      const { service, approval } = userScopeOf(ctx);
      const type = roleToTicketUserType(role) ?? TicketUserType.ASSIGNEE;
      // Valider l'existence des acteurs AVANT de proposer le plan.
      const missingGroups: number[] = [];
      for (const gid of groups_id ?? []) {
        try {
          await service.getGroup(gid);
        } catch {
          missingGroups.push(gid);
        }
      }
      if (missingGroups.length > 0) {
        throw new GlpiError("INVALID_INPUT", `Groupe(s) GLPI inexistant(s) : ${missingGroups.map((id) => `#${id}`).join(", ")}`);
      }
      const missingUsers: number[] = [];
      for (const uid of users_id ?? []) {
        try {
          await service.getUser(uid);
        } catch {
          missingUsers.push(uid);
        }
      }
      if (missingUsers.length > 0) {
        throw new GlpiError("INVALID_INPUT", `Utilisateur(s) GLPI inexistant(s) : ${missingUsers.map((id) => `#${id}`).join(", ")}`);
      }
      const current = await service.getTicket(ticket_id);
      const labeler = await makeAssignmentLabeler(service, { users_id, groups_id });
      const { lines, summary } = describeAssignment(
        current,
        { users_id, groups_id, type },
        labeler,
      );
      const staged = approval.stage({
        kind: "ticket.assign",
        summary,
        detail: formatLines(lines),
        execute: async () => {
          const out: Record<string, unknown> = {};
          if (users_id?.length) out["users"] = await service.assignTicketUsers(ticket_id, users_id, type);
          if (groups_id?.length) out["groups"] = await service.assignTicketGroups(ticket_id, groups_id, type);
          return out;
        },
      });
      return planResponse(staged, config.writes.pendingTtlSec);
    },
  });

  addTool("write", {
    name: "glpi_unassign_ticket_plan",
    description:
      "PRÉPARE le retrait d'utilisateurs et/ou de groupes d'un ticket GLPI (rôle assignee, requester, observer ou tous si omis). Aucune écriture immédiate.",
    destructive: true,
    parameters: z.object({
      ticket_id: z.number().int().positive(),
      users_id: z.array(z.number().int().positive()).optional(),
      groups_id: z.array(z.number().int().positive()).optional(),
      role: z.enum(["assignee", "requester", "observer"]).optional().describe("Rôle ciblé (tous rôles si omis)"),
    }),
    execute: async ({ ticket_id, users_id, groups_id, role }, ctx) => {
      assertWritable(config, ctx.session);
      if ((!users_id || users_id.length === 0) && (!groups_id || groups_id.length === 0)) {
        throw new GlpiError(
          "INVALID_INPUT",
          "Fournissez au moins un identifiant dans users_id ou groups_id.",
        );
      }
      const { service, approval } = userScopeOf(ctx);
      const type = roleToTicketUserType(role);
      const current = await service.getTicket(ticket_id);
      const labeler = await makeAssignmentLabeler(service, { users_id, groups_id });
      const lines = [
        { field: "Ticket", from: "", to: `#${current.id} — ${current.title}` },
        { field: "Rôle", from: "", to: role ?? "Tous les rôles" },
        ...(users_id?.length ? [{ field: "Utilisateurs retirés", from: "", to: labeler("User", users_id) }] : []),
        ...(groups_id?.length ? [{ field: "Groupes retirés", from: "", to: labeler("Group", groups_id) }] : []),
      ];
      const staged = approval.stage({
        kind: "ticket.unassign",
        summary: `Retirer des acteurs du ticket #${ticket_id}`,
        detail: formatLines(lines),
        execute: async () => {
          const out: Record<string, unknown> = {};
          if (users_id?.length) {
            out["users"] = await Promise.all(
              users_id.map((uid) => service.removeTicketUser(ticket_id, uid, type)),
            );
          }
          if (groups_id?.length) {
            out["groups"] = await Promise.all(
              groups_id.map((gid) => service.removeTicketGroup(ticket_id, gid, type)),
            );
          }
          return out;
        },
      });
      return planResponse(staged, config.writes.pendingTtlSec);
    },
  });

  addTool("write", {
    name: "glpi_link_ticket_item_plan",
    description:
      "PRÉPARE l'association d'un matériel / actif GLPI (Computer, Printer, Monitor...) à un ticket (Item_Ticket). Aucune écriture immédiate.",
    parameters: z.object({
      ticket_id: z.number().int().positive(),
      itemtype: z.enum(ASSET_ITEMTYPES),
      items_id: z.number().int().positive().describe("ID du matériel / actif à lier"),
    }),
    execute: async ({ ticket_id, itemtype, items_id }, ctx) => {
      assertWritable(config, ctx.session);
      const { service, approval } = userScopeOf(ctx);
      const [current, assetName] = await Promise.all([
        service.getTicket(ticket_id),
        service.resolver.label(itemtype, items_id),
      ]);
      const lines = [
        { field: "Ticket", from: "", to: `#${current.id} — ${current.title}` },
        { field: "Élément lié", from: "", to: `${itemtype} ${assetName ?? `#${items_id}`} (#${items_id})` },
      ];
      const staged = approval.stage({
        kind: "ticket.link_item",
        summary: `Associer ${itemtype} #${items_id} au ticket #${ticket_id}`,
        detail: formatLines(lines),
        execute: () => service.linkTicketItem(ticket_id, itemtype, items_id),
      });
      return planResponse(staged, config.writes.pendingTtlSec);
    },
  });

  addTool("write", {
    name: "glpi_unlink_ticket_item_plan",
    description:
      "PRÉPARE la suppression d'un lien matériel/ticket (Item_Ticket) à partir de son `link_id` (visible via glpi_get_ticket_linked_items). Aucune écriture immédiate.",
    destructive: true,
    parameters: z.object({
      link_id: z.number().int().positive().describe("Identifiant du lien Item_Ticket (link_id)"),
    }),
    execute: async ({ link_id }, ctx) => {
      assertWritable(config, ctx.session);
      const { service, approval } = userScopeOf(ctx);
      const staged = approval.stage({
        kind: "ticket.unlink_item",
        summary: `Supprimer le lien matériel Item_Ticket #${link_id}`,
        detail: formatLines([{ field: "Lien Item_Ticket", from: `#${link_id}`, to: "Supprimé" }]),
        execute: () => service.unlinkTicketItem(link_id),
      });
      return planResponse(staged, config.writes.pendingTtlSec);
    },
  });

  addTool("write", {
    name: "glpi_link_tickets_plan",
    description:
      "PRÉPARE la liaison entre deux tickets GLPI (Ticket_Ticket : link=Lié à, duplicate=Doublon de, son_of=Fils de, parent_of=Parent de). Aucune écriture immédiate.",
    parameters: z.object({
      ticket_id: z.number().int().positive(),
      linked_ticket_id: z.number().int().positive(),
      link_type: z.enum(["link", "duplicate", "son_of", "parent_of"]).default("link"),
    }),
    execute: async ({ ticket_id, linked_ticket_id, link_type }, ctx) => {
      assertWritable(config, ctx.session);
      const { service, approval } = userScopeOf(ctx);
      const code =
        link_type === "duplicate"
          ? TicketLinkType.DUPLICATE
          : link_type === "son_of"
            ? TicketLinkType.SON_OF
            : link_type === "parent_of"
              ? TicketLinkType.PARENT_OF
              : TicketLinkType.LINK;
      const [t1, t2] = await Promise.all([
        service.getTicket(ticket_id),
        service.getTicket(linked_ticket_id),
      ]);
      const lines = [
        { field: "Ticket source", from: "", to: `#${t1.id} — ${t1.title}` },
        { field: "Relation", from: "", to: service.ticketLinkTypeLabel(code) },
        { field: "Ticket cible", from: "", to: `#${t2.id} — ${t2.title}` },
      ];
      const staged = approval.stage({
        kind: "ticket.link_tickets",
        summary: `Lier le ticket #${ticket_id} (${service.ticketLinkTypeLabel(code)}) au ticket #${linked_ticket_id}`,
        detail: formatLines(lines),
        execute: () => service.linkTickets(ticket_id, linked_ticket_id, code),
      });
      return planResponse(staged, config.writes.pendingTtlSec);
    },
  });

  addTool("write", {
    name: "glpi_upload_ticket_document_plan",
    description:
      "PRÉPARE le téléversement d'une pièce jointe (contenu encodé en base64) et son association à un ticket GLPI. Aucune écriture immédiate.",
    parameters: z.object({
      ticket_id: z.number().int().positive(),
      filename: z.string().min(1).describe("Nom du fichier (ex. capture.png, rapport.txt)"),
      content_base64: z.string().min(1).describe("Contenu binaire encodé en base64"),
      name: z.string().optional().describe("Nom d'affichage du document dans GLPI (défaut: filename)"),
      mime_type: z.string().default("application/octet-stream").describe("Type MIME (ex. text/plain, application/pdf)"),
    }),
    execute: async ({ ticket_id, filename, content_base64, name, mime_type }, ctx) => {
      assertWritable(config, ctx.session);
      const { service, approval } = userScopeOf(ctx);
      const current = await service.getTicket(ticket_id);
      const approxBytes = Buffer.from(content_base64, "base64").length;
      const lines = [
        { field: "Ticket", from: "", to: `#${current.id} — ${current.title}` },
        { field: "Fichier", from: "", to: filename },
        { field: "Nom GLPI", from: "", to: name ?? filename },
        { field: "Type MIME", from: "", to: mime_type },
        { field: "Taille", from: "", to: `${approxBytes} octets` },
      ];
      const staged = approval.stage({
        kind: "ticket.upload_document",
        summary: `Joindre « ${filename} » au ticket #${ticket_id}`,
        detail: formatLines(lines),
        execute: () =>
          service.uploadTicketDocument(ticket_id, {
            filename,
            contentBase64: content_base64,
            name,
            mimeType: mime_type,
          }),
      });
      return planResponse(staged, config.writes.pendingTtlSec);
    },
  });

  addTool("write", {
    name: "glpi_delete_ticket_plan",
    description:
      "PRÉPARE la suppression d'un ticket GLPI (mise à la corbeille par défaut, ou purge définitive si purge=true). Action destructive — aucune écriture immédiate.",
    destructive: true,
    parameters: z.object({
      ticket_id: z.number().int().positive(),
      purge: z.boolean().default(false).describe("false = corbeille (défaut), true = purge définitive irréversible"),
    }),
    execute: async ({ ticket_id, purge }, ctx) => {
      assertWritable(config, ctx.session);
      const { service, approval } = userScopeOf(ctx);
      const current = await service.getTicket(ticket_id);
      const lines = [
        { field: "Ticket", from: "", to: `#${current.id} — ${current.title}` },
        { field: "Statut actuel", from: "", to: current.status.label },
        { field: "Mode", from: "", to: purge ? "PURGE DÉFINITIVE (irréversible)" : "Mise à la corbeille" },
      ];
      const staged = approval.stage({
        kind: "ticket.delete",
        summary: `${purge ? "Purger définitivement" : "Mettre à la corbeille"} le ticket #${ticket_id}`,
        detail: formatLines(lines),
        execute: () => service.deleteTicket(ticket_id, purge),
      });
      return planResponse(staged, config.writes.pendingTtlSec);
    },
  });

  return registered;
}
