import { FastMCP } from "fastmcp";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, type ResolvedConfig } from "./config.js";
import { GlpiClient } from "./glpi/client.js";
import { GlpiService } from "./service/service.js";
import { ApprovalStore } from "./mcp/approval.js";
import { EventStore } from "./events/store.js";
import { GlpiEventCollector } from "./events/collector.js";
import { registerTools } from "./mcp/tools.js";
import { registerResources } from "./mcp/resources.js";
import { GlpiNotConfiguredError } from "./glpi/errors.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const VERSION = "0.1.0";

function log(cfg: ResolvedConfig, level: string, msg: string, ...args: unknown[]): void {
  const order = { debug: 10, info: 20, warn: 30, error: 40 } as const;
  if ((order[level as keyof typeof order] ?? 20) >= (order[cfg.logger.level as keyof typeof order] ?? 20)) {
    // eslint-disable-next-line no-console
    console.error(`[glpia:${level}] ${msg}`, ...args);
  }
}

export async function main(argv = process.argv): Promise<void> {
  const cfg = loadConfig();
  const evtDb = cfg.env.GLPI_EVENT_POLL_INTERVAL > 0
    ? join(__dirname, "..", "data", "events.db")
    : ":memory:";
  const store = new EventStore(evtDb);
  const approval = new ApprovalStore(cfg.writes.pendingTtlSec);

  const client = new GlpiClient(cfg);
  const service = new GlpiService(client, cfg);

  // Mode non configuré : on démarre quand même (les outils d'écriture/lecture
  // renvoient une erreur explicite), mais on l'annonce clairement.
  if (!client.configured) {
    log(cfg, "warn", "GLPI non configuré (variables manquantes). Consultez .env.example.");
  }

  const server = new FastMCP({
    name: "glpia",
    version: VERSION,
    instructions:
      "Serveur MCP GLPI. Les outils de LECTURE (glpi_get_*, glpi_search_*) sont immédiats. " +
      "Les modifications d'écriture passent par un flux en 2 temps : préparer avec un outil " +
      "'_plan' (glpi_add_followup_plan, glpi_update_ticket_plan, ...) qui renvoie un action_id " +
      "et un résumé lisible, présenter ce résumé à l'utilisateur, puis valider explicitement via " +
      "glpi_confirm_action. Ne JAMAIS exécuter une écriture sans confirmation utilisateur. " +
      "Consultez glpi_events_pending à chaque tour pour tenir compte des modifications externes.",
  });

  registerTools(server, { service, approval, store, cfg });
  registerResources(server, { service, store });

  // Collecteur d'événements (polling) : notifie la ressource quand de nouveaux
  // événements sont détectés.
  let collector: GlpiEventCollector | null = null;
  if (cfg.events.pollIntervalSec > 0) {
    collector = new GlpiEventCollector(service, store, {
      lookbackSec: cfg.events.lookbackSec,
      onError: (e) => log(cfg, "warn", "collecteur d'événements", e),
      // Nouveaux événements détectés : notifie le client MCP (si abonné) pour
      // qu'il réinjecte l'information dans le contexte de l'agent.
      onInsert: (events) => {
        log(cfg, "debug", `${events.length} événement(s) détecté(s)`, events.length);
        void server.sendResourceUpdated("glpi://events/pending").catch(() => undefined);
      },
    });
    collector.start(cfg.events.pollIntervalSec);
    log(cfg, "info", `Collecteur d'événements démarré (intervalle ${cfg.events.pollIntervalSec}s)`);
  } else {
    log(cfg, "info", "Collecteur d'événements désactivé (GLPI_EVENT_POLL_INTERVAL=0)");
  }

  const shutdown = () => {
    collector?.stop();
    void client
      .killSession()
      .catch(() => undefined)
      .finally(() => store.close());
  };
  process.on("SIGINT", () => {
    shutdown();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    shutdown();
    process.exit(0);
  });

  try {
    if (cfg.mcp.transport === "httpStream") {
      await server.start({ transportType: "httpStream", httpStream: { port: cfg.mcp.port, host: "0.0.0.0" } });
      log(cfg, "info", `GLPIA démarré en HTTP Stream sur le port ${cfg.mcp.port}`);
    } else {
      await server.start({ transportType: "stdio" });
      log(cfg, "info", "GLPIA démarré en stdio");
    }
  } catch (e) {
    if (e instanceof Error && e.message.includes("GLPI_NOT_CONFIGURED")) {
      throw e;
    }
    log(cfg, "error", "Échec au démarrage du serveur", e instanceof Error ? e.message : e);
    shutdown();
    process.exit(1);
  }
}

// Point d'entrée lorsqu'exécuté directement.
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href) {
  main().catch((e) => {
    if (e instanceof GlpiNotConfiguredError) {
      // eslint-disable-next-line no-console
      console.error(e.message);
      process.exit(1);
    }
    throw e;
  });
}
