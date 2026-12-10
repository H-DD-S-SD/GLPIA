#!/usr/bin/env node
import { FastMCP } from "fastmcp";
import { createHash, timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import type http from "node:http";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadConfig, type GlpiConfig, type ResolvedConfig } from "./config.js";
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

function parseCliOverrides(argv: string[]): Partial<GlpiConfig> {
  const out: Partial<GlpiConfig> = {};
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--http" || arg === "--http-stream") {
      out.MCP_TRANSPORT = "httpStream";
    } else if (arg === "--stdio") {
      out.MCP_TRANSPORT = "stdio";
    } else if (arg === "--stateless") {
      out.MCP_HTTP_STATELESS = "true" as unknown as boolean;
    } else if (arg === "--port" && argv[i + 1]) {
      out.MCP_HTTP_PORT = Number(argv[++i]);
    } else if (arg === "--host" && argv[i + 1]) {
      out.MCP_HTTP_HOST = argv[++i];
    }
  }
  return out;
}

function safeTokenEquals(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb);
}

function extractRequestToken(req: http.IncomingMessage): string {
  const auth = req.headers.authorization;
  if (typeof auth === "string") {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m?.[1]) return m[1].trim();
  }
  const apiKey = req.headers["x-api-key"];
  if (typeof apiKey === "string" && apiKey.trim()) {
    return apiKey.trim();
  }
  return "";
}

export async function main(argv = process.argv): Promise<void> {
  const cfg = loadConfig(parseCliOverrides(argv));
  const dataDir = cfg.dataDir || join(__dirname, "..", "data");
  const evtDb = cfg.env.GLPI_EVENT_POLL_INTERVAL > 0
    ? join(dataDir, "events.db")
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

  const authenticate =
    cfg.mcp.transport === "httpStream" && cfg.mcp.authToken
      ? async (req: http.IncomingMessage) => {
          if (!req) return undefined;
          const token = extractRequestToken(req);
          if (!token || !safeTokenEquals(token, cfg.mcp.authToken)) {
            return undefined;
          }
          return { authenticated: true };
        }
      : undefined;

  const server = new FastMCP({
    name: "glpia",
    version: VERSION,
    ...(authenticate ? { authenticate } : {}),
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

  const cleanup = () => {
    collector?.stop();
    void client
      .killSession()
      .catch(() => undefined)
      .finally(() => store.close());
  };
  process.on("SIGINT", () => {
    cleanup();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(0);
  });

  try {
    if (cfg.mcp.transport === "httpStream") {
      await server.start({
        transportType: "httpStream",
        httpStream: {
          port: cfg.mcp.port,
          host: cfg.mcp.host,
          endpoint: cfg.mcp.endpoint,
          stateless: cfg.mcp.stateless,
        },
      });
      const displayHost = cfg.mcp.host === "0.0.0.0" ? "localhost" : cfg.mcp.host;
      log(
        cfg,
        "info",
        `GLPIA démarré en HTTP Stream (${cfg.mcp.host}:${cfg.mcp.port}) — ` +
          `MCP: http://${displayHost}:${cfg.mcp.port}${cfg.mcp.endpoint} | ` +
          `SSE: http://${displayHost}:${cfg.mcp.port}/sse | ` +
          `Health: http://${displayHost}:${cfg.mcp.port}/health | ` +
          `Auth: ${cfg.mcp.authToken ? "Bearer / X-API-Key" : "désactivée (usage local)"}`,
      );
    } else {
      await server.start({ transportType: "stdio" });
      log(cfg, "info", "GLPIA démarré en stdio");
    }
  } catch (e) {
    if (e instanceof Error && e.message.includes("GLPI_NOT_CONFIGURED")) {
      throw e;
    }
    log(cfg, "error", "Échec au démarrage du serveur", e instanceof Error ? e.message : e);
    cleanup();
    process.exit(1);
  }
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  main().catch((e) => {
    if (e instanceof GlpiNotConfiguredError) {
      // eslint-disable-next-line no-console
      console.error(e.message);
      process.exit(1);
    }
    throw e;
  });
}
