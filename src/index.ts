#!/usr/bin/env node
import { dirname, join } from "node:path";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { FastMCP } from "fastmcp";
import { GlpiClient, GlpiService } from "@pablo/glpi-api";
import {
  loadConfig,
  publicConfigView,
  toGlpiClientConfig,
  toGlpiServiceOptions,
  type ResolvedConfig,
} from "./config.js";
import { EventStore } from "./events/store.js";
import { GlpiEventCollector } from "./events/collector.js";
import { ApprovalStore } from "./mcp/approval.js";
import { registerTools } from "./mcp/tools.js";
import { registerResources } from "./mcp/resources.js";
import { maybeRunUpdate } from "@pablo/forgejo-updater";
import {
  ScopeManager,
  createHttpAuthenticator,
  type McpAuthSession,
} from "./mcp/scopes.js";

function readPackageVersion(): string {
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" && pkg.version ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

// Dérivée de package.json : un seul endroit à mettre à jour lors d'une release.
export const GLPIA_VERSION = (readPackageVersion().match(/^\d+\.\d+\.\d+/) ? readPackageVersion() : "0.0.0") as `${number}.${number}.${number}`;
export const VERSION = GLPIA_VERSION;

export {
  loadConfig,
  publicConfigView,
  toGlpiClientConfig,
  toGlpiServiceOptions,
  type ResolvedConfig,
  type ToolGroup,
} from "./config.js";
export { EventStore, type GlpiEvent, type StoredEvent } from "./events/store.js";
export { GlpiEventCollector, glpiDateToIso } from "./events/collector.js";
export { ApprovalStore, type PendingAction, type PendingActionView } from "./mcp/approval.js";
export { registerTools, type ToolDeps } from "./mcp/tools.js";
export { registerResources, type ResourceDeps } from "./mcp/resources.js";
export {
  ScopeManager,
  createHttpAuthenticator,
  extractBearerOrApiKey,
  extractGlpiUserToken,
  extractReadOnlyOverride,
  isEffectiveReadOnly,
  type McpAuthSession,
  type SessionScope,
} from "./mcp/scopes.js";

const LEVELS = { debug: 0, info: 1, warn: 2, error: 3 } as const;

function makeLogger(level: keyof typeof LEVELS) {
  const min = LEVELS[level];
  return (lvl: keyof typeof LEVELS, msg: string, extra?: Record<string, unknown>) => {
    if (LEVELS[lvl] < min) return;
    const line = extra ? `${msg} ${JSON.stringify(extra)}` : msg;
    process.stderr.write(`[glpia][${lvl.toUpperCase()}] ${line}\n`);
  };
}

/** Applique les options CLI par-dessus les variables d'environnement. */
export function applyCliArgs(argv: string[], baseEnv: NodeJS.ProcessEnv = process.env): {
  env: NodeJS.ProcessEnv;
  printConfig: boolean;
  showHelp: boolean;
} {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  let printConfig = false;
  let showHelp = false;

  const valueAfter = (i: number, flag: string): string => {
    const val = argv[i + 1];
    if (val === undefined || val.startsWith("--")) {
      throw new Error(`Option ${flag} attend une valeur.`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") {
      showHelp = true;
    } else if (a === "--print-config") {
      printConfig = true;
    } else if (a === "--http") {
      env["MCP_TRANSPORT"] = "httpStream";
    } else if (a === "--stdio") {
      env["MCP_TRANSPORT"] = "stdio";
    } else if (a === "--stateless") {
      env["MCP_HTTP_STATELESS"] = "true";
    } else if (a === "--stateful") {
      env["MCP_HTTP_STATELESS"] = "false";
    } else if (a === "--readonly") {
      env["GLPI_READONLY"] = "true";
    } else if (a === "--readwrite") {
      env["GLPI_READONLY"] = "false";
    } else if (a === "--host") {
      env["MCP_HTTP_HOST"] = valueAfter(i++, a);
    } else if (a === "--port") {
      env["MCP_HTTP_PORT"] = valueAfter(i++, a);
    } else if (a === "--endpoint") {
      env["MCP_HTTP_ENDPOINT"] = valueAfter(i++, a);
    } else if (a === "--glpi-url") {
      env["GLPI_URL"] = valueAfter(i++, a);
    } else if (a === "--glpi-version") {
      env["GLPI_VERSION"] = valueAfter(i++, a);
    } else if (a === "--tool-groups") {
      env["MCP_ENABLED_TOOL_GROUPS"] = valueAfter(i++, a);
    } else if (a === "--disable-tools") {
      env["MCP_DISABLED_TOOLS"] = valueAfter(i++, a);
    } else if (a === "--log-level") {
      env["LOG_LEVEL"] = valueAfter(i++, a);
    } else if (a === "--poll-interval") {
      env["GLPI_EVENT_POLL_INTERVAL"] = valueAfter(i++, a);
    } else if (a === "--cache-ttl") {
      env["GLPI_CACHE_TTL"] = valueAfter(i++, a);
    }
  }

  return { env, printConfig, showHelp };
}

export interface GlpiaRuntime {
  config: ResolvedConfig;
  server: FastMCP<McpAuthSession>;
  scopes: ScopeManager;
  store: EventStore;
  collector: GlpiEventCollector | null;
  registeredTools: string[];
  start: () => Promise<void>;
  shutdown: () => Promise<void>;
}

/** Instancie un serveur MCP GLPIA complet et personnalisable (usage CLI ou programmatique). */
export function createGlpiaServer(cfg: ResolvedConfig): GlpiaRuntime {
  const log = makeLogger(cfg.logLevel);
  if (cfg.glpi.appToken.length === 0) {
    log(
      "warn",
      "GLPI_APP_TOKEN est vide : tout appel aux données GLPI échouera (GLPI répond « le paramètre app_token est manquant »). Renseignez GLPI_APP_TOKEN dans le .env, puis Docker : docker compose up -d --force-recreate (un simple restart ne recharge pas env_file) ; Node natif : redémarrer le service.",
    );
  }
  const defaultClient = new GlpiClient(toGlpiClientConfig(cfg));
  const defaultService = new GlpiService(defaultClient, toGlpiServiceOptions(cfg));
  const defaultApproval = new ApprovalStore(cfg.writes.pendingTtlSec);
  const scopes = new ScopeManager(
    cfg,
    { client: defaultClient, service: defaultService, approval: defaultApproval },
    cfg.mcp.maxScopes,
  );
  const dbPath =
    cfg.events.pollIntervalSec > 0 ? join(cfg.events.dataDir, "events.sqlite") : ":memory:";
  const store = new EventStore(dbPath);
  store.prune(cfg.events.pruneDays);

  const authenticate = createHttpAuthenticator(cfg);
  const server = new FastMCP<McpAuthSession>({
    name: cfg.mcp.serverName,
    version: GLPIA_VERSION,
    instructions: cfg.mcp.instructions,
    ...(authenticate ? { authenticate } : {}),
  });

  const registeredTools = registerTools(server, {
    config: cfg,
    service: defaultService,
    approval: defaultApproval,
    store,
    resolveScope: (session) => scopes.resolve(session),
    requireUserScope: (session) => scopes.requireUserScope(session),
  });
  registerResources(server, {
    config: cfg,
    service: defaultService,
    store,
    resolveScope: (session) => scopes.resolve(session),
    requireUserScope: (session) => scopes.requireUserScope(session),
  });

  const collector: GlpiEventCollector | null = null;
  if (cfg.events.pollIntervalSec > 0) {
    log(
      "warn",
      "GLPI_EVENT_POLL_INTERVAL ignoré : en mode multi-utilisateur sans compte de service, aucun user_token global n'est stocké dans .env.",
      { pollIntervalSec: cfg.events.pollIntervalSec },
    );
  }

  const start = async (): Promise<void> => {
    if (cfg.mcp.transport === "httpStream") {
      await server.start({
        transportType: "httpStream",
        httpStream: {
          host: cfg.mcp.httpHost,
          port: cfg.mcp.httpPort,
          endpoint: cfg.mcp.httpEndpoint as `/${string}`,
          stateless: cfg.mcp.httpStateless,
        },
      });
      log("info", "Serveur MCP GLPIA démarré (HTTP Stream multi-utilisateur)", {
        url: `http://${cfg.mcp.httpHost}:${cfg.mcp.httpPort}${cfg.mcp.httpEndpoint}`,
        stateless: cfg.mcp.httpStateless,
        readOnly: cfg.writes.readOnly,
        tools: registeredTools.length,
        hasAppToken: cfg.glpi.appToken.length > 0,
        auth: cfg.mcp.authToken ? "mcp-token+user-header" : "per-user-header",
      });
    } else {
      await server.start({ transportType: "stdio" });
      log("info", "Serveur MCP GLPIA démarré (stdio)", {
        glpi: `${cfg.glpi.url}${cfg.glpi.apiPrefix}`,
        readOnly: cfg.writes.readOnly,
        tools: registeredTools.length,
      });
    }
  };

  const shutdown = async (): Promise<void> => {
    await scopes.closeAll();
    store.close();
  };

  return { config: cfg, server, scopes, store, collector, registeredTools, start, shutdown };
}

function printHelp(): void {
  process.stdout.write(`GLPIA v${GLPIA_VERSION} — Serveur MCP personnalisable pour GLPI (10 & 11)

Usage : glpia [options]

Options CLI (surchargent .env) :
  --http | --stdio          Transport MCP (défaut: httpStream multi-utilisateur)
  --host <ip>               Hôte HTTP (défaut: 127.0.0.1)
  --port <port>             Port HTTP (défaut: 8443)
  --endpoint <path>         Endpoint HTTP Stream (défaut: /mcp)
  --stateless | --stateful  Mode HTTP sans état (défaut: stateful)
  --readonly | --readwrite  Active/désactive la lecture seule (défaut: readonly)
  --glpi-url <url>          URL de l'instance GLPI
  --glpi-version <10|11>    Version API GLPI (10=/apirest.php, 11=/api.php/v1)
  --tool-groups <csv>       Groupes exposés (read,write,events,approval)
  --disable-tools <csv>     Outils MCP à masquer (noms séparés par virgule)
  --poll-interval <sec>     Intervalle de collecte d'événements (0 = off)
  --cache-ttl <sec>         TTL du cache de lecture GLPI (défaut: 30)
  --log-level <lvl>         debug | info | warn | error
  --print-config            Affiche la configuration effective (sans secrets) et quitte
  update | --update [tag]   Met à jour GLPIA depuis les releases Forgejo (@pablo/forgejo-updater)
  -h, --help                Affiche cette aide
`);
}

export async function main(argv = process.argv): Promise<void> {
  const updateRc = await maybeRunUpdate(argv, { repo: "pablo/GLPIA", currentVersion: GLPIA_VERSION });
  if (updateRc !== null) {
    process.exitCode = updateRc;
    return;
  }

  const { env, printConfig, showHelp } = applyCliArgs(argv.slice(2), process.env);
  if (showHelp) {
    printHelp();
    return;
  }

  const cfg = loadConfig(env);
  if (printConfig) {
    process.stdout.write(`${JSON.stringify(publicConfigView(cfg), null, 2)}\n`);
    return;
  }

  const runtime = createGlpiaServer(cfg);
  const stop = async () => {
    await runtime.shutdown();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop());
  process.on("SIGTERM", () => void stop());

  await runtime.start();
}

const isEntrypoint = (() => {
  try {
    const argv1 = process.argv[1];
    if (!argv1) return false;
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(argv1);
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  main().catch((e) => {
    process.stderr.write(`[glpia][FATAL] ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  });
}
