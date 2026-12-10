import type { FastMCP } from "fastmcp";
import type { GlpiService } from "@pablo/glpi-api";
import { publicConfigView, type ResolvedConfig } from "../config.js";
import type { EventStore } from "../events/store.js";
import type { McpAuthSession, SessionScope } from "./scopes.js";

export interface ResourceDeps {
  config: ResolvedConfig;
  service: GlpiService;
  store: EventStore;
  resolveScope?: (session?: McpAuthSession) => Pick<SessionScope, "service">;
}

/**
 * Enregistre les ressources MCP :
 *   - `glpi://config`                 : configuration effective du serveur MCP (sans secrets)
 *   - `glpi://tickets/{id}`           : détail normalisé d'un ticket GLPI
 *   - `glpi://tickets/{id}/timeline`  : timeline chronologique d'un ticket GLPI
 *   - `glpi://events/pending`         : événements détectés non encore consommés
 */
export function registerResources(server: FastMCP<McpAuthSession>, deps: ResourceDeps): void {
  const { config, service: defaultService, store, resolveScope } = deps;
  if (!config.mcp.exposeResources) return;

  const getService = (auth?: McpAuthSession): GlpiService =>
    resolveScope ? resolveScope(auth).service : defaultService;

  server.addResource({
    uri: "glpi://config",
    name: "Configuration active du serveur MCP GLPIA",
    description:
      "Paramètres effectifs du serveur MCP (transport, groupes d'outils, limites, lecture seule, options client GLPI) sans aucun secret.",
    mimeType: "application/json",
    load: async () => ({
      text: JSON.stringify(publicConfigView(config), null, 2),
      mimeType: "application/json",
    }),
  });

  server.addResourceTemplate({
    uriTemplate: "glpi://tickets/{id}",
    name: "Détail d'un ticket GLPI",
    description: "Fiche complète et normalisée d'un ticket GLPI (libellés + acteurs résolus)",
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
    description: "Suivis, tâches, solutions, documents et validations d'un ticket, triés chronologiquement",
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
      "Événements GLPI détectés (nouveaux suivis, tickets modifiés, solutions) non encore consommés par l'agent. Consommez-les via glpi_events_consume.",
    mimeType: "application/json",
    load: async () => ({
      text: JSON.stringify(store.listPending(), null, 2),
      mimeType: "application/json",
    }),
  });
}
