import type { FastMCP } from "fastmcp";
import type { GlpiService } from "../service/service.js";
import type { EventStore } from "../events/store.js";
import type { McpAuthSession, SessionScope } from "./scopes.js";

export interface ResourceDeps {
  service: GlpiService;
  store: EventStore;
  resolveScope?: (session?: McpAuthSession) => Pick<SessionScope, "service">;
}

/**
 * Enregistre les ressources MCP.
 *
 * Les ressources permettent à l'agent de lire du contenu « fourni par le
 * serveur » sans appel d'outil. On expose :
 *   - glpi://tickets/{id}            : détail d'un ticket
 *   - glpi://tickets/{id}/timeline   : timeline d'un ticket
 *   - glpi://events/pending          : événements non encore injectés
 * Le serveur notifie le client (`notifications/resources/updated`) quand de
 * nouveaux événements arrivent, pour l'injecter dans le contexte de l'agent.
 */
export function registerResources(server: FastMCP<McpAuthSession>, deps: ResourceDeps): void {
  const { service: defaultService, store, resolveScope } = deps;
  const getService = (auth?: McpAuthSession): GlpiService =>
    resolveScope ? resolveScope(auth).service : defaultService;

  server.addResourceTemplate({
    uriTemplate: "glpi://tickets/{id}",
    name: "Détail d'un ticket GLPI",
    description: "Fiche complète d'un ticket GLPI",
    mimeType: "application/json",
    arguments: [{ name: "id", required: true }],
    load: async (args, auth) => {
      const t = await getService(auth).getTicket(Number(args.id));
      return { text: JSON.stringify(t, null, 2), mimeType: "application/json" };
    },
  });

  server.addResourceTemplate({
    uriTemplate: "glpi://tickets/{id}/timeline",
    name: "Timeline d'un ticket GLPI",
    description: "Suivis, tâches, solutions et documents d'un ticket, chronologiques",
    mimeType: "application/json",
    arguments: [{ name: "id", required: true }],
    load: async (args, auth) => ({
      text: JSON.stringify(await getService(auth).getTimeline(Number(args.id)), null, 2),
      mimeType: "application/json",
    }),
  });

  server.addResource({
    uri: "glpi://events/pending",
    name: "Événements GLPI en attente d'injection",
    description:
      "Événements GLPI détectés (nouveaux suivis, tickets modifiés, solutions) non encore consumés par l'agent. Consommez-les via glpi_events_consume après les avoir présentés.",
    mimeType: "application/json",
    load: async () => ({
      text: JSON.stringify(store.listPending(), null, 2),
      mimeType: "application/json",
    }),
  });
}
