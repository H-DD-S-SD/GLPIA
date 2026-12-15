import "dotenv/config";
import { z } from "zod";
import type { GlpiClientConfig, GlpiServiceOptions } from "@pablo/glpi-api";

export type ToolGroup = "read" | "write" | "events" | "approval";

export const ALL_TOOL_GROUPS: readonly ToolGroup[] = ["read", "write", "events", "approval"] as const;

export const DEFAULT_MCP_INSTRUCTIONS = [
  "GLPIA — serveur MCP multi-utilisateur pour l'ITSM GLPI (10 et 11).",
  "Chaque utilisateur fournit sa propre clé API GLPI (user_token) depuis son frontend (en-tête Authorization ou X-GLPI-User-Token).",
  "Toutes les réponses sont normalisées en champs nommés avec libellés humains et identifiants.",
  "RÈGLE DE SÉCURITÉ : aucune écriture n'est immédiate. Chaque outil *_plan prépare une action",
  "et renvoie un pending_id + un récapitulatif lisible. Présente ce récapitulatif à l'utilisateur",
  "et n'appelle glpi_confirm_action qu'après son accord explicite.",
].join(" ");

const boolStr = (def: boolean) =>
  z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((v) => {
      if (v === undefined || v === "") return def;
      if (typeof v === "boolean") return v;
      return ["1", "true", "yes", "on"].includes(v.toLowerCase().trim());
    });

const intStr = (def: number, min = 0) =>
  z
    .union([z.number(), z.string()])
    .optional()
    .transform((v) => {
      if (v === undefined || v === "") return def;
      const n = Number(v);
      return Number.isFinite(n) && n >= min ? Math.trunc(n) : def;
    });

const optIntStr = () =>
  z
    .union([z.number(), z.string()])
    .optional()
    .transform((v) => {
      if (v === undefined || v === "") return null;
      const s = String(v).trim().toLowerCase();
      if (s === "none" || s === "null" || s === "off") return null;
      const n = Number(s);
      return Number.isInteger(n) && n >= 0 ? n : null;
    });

const csvList = (def: string[]) =>
  z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v.trim() === "") return def;
      return v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    });

const RawConfigSchema = z.object({
  // --- Connexion & client GLPI (@pablo/glpi-api) ---
  // Note : aucun user_token n'est stocké dans .env (architecture multi-utilisateur :
  // chaque utilisateur transmet sa propre clé API GLPI depuis le frontend MCP).
  GLPI_URL: z.string().url("GLPI_URL doit être une URL valide (ex. https://glpi.exemple.fr)"),
  GLPI_VERSION: z.enum(["10", "11"]).default("10"),
  GLPI_API_PREFIX: z.string().optional().default(""),
  GLPI_APP_TOKEN: z.string().optional().default(""),
  GLPI_VERIFY_TLS: boolStr(false),
  GLPI_TIMEOUT_MS: intStr(15_000, 1_000),
  GLPI_AUTO_ELEVATE_PROFILE: boolStr(true),
  GLPI_PROFILE_PREFERENCE: csvList(["super-admin", "admin"]),
  GLPI_ACTIVE_ENTITY_ID: optIntStr(),
  GLPI_ACTIVE_ENTITY_RECURSIVE: boolStr(true),
  GLPI_CACHE_TTL: intStr(30, 0),
  GLPI_CACHE_MAX_ENTRIES: intStr(5_000, 10),

  // --- Normalisation & confort LLM (@pablo/glpi-api GlpiService) ---
  GLPI_NAME_CACHE_TTL: intStr(600, 0),
  GLPI_STRIP_HTML: boolStr(true),
  GLPI_INCLUDE_RAW: boolStr(false),
  GLPI_DEFAULT_LIMIT: intStr(25, 1),
  GLPI_MAX_LIMIT: intStr(200, 1),

  // --- Écritures & approbation ---
  // Lecture seule activée par défaut pour éviter toute écriture non voulue.
  GLPI_READONLY: boolStr(true),
  GLPI_HIDE_WRITE_TOOLS_IN_READONLY: boolStr(false),
  GLPI_PENDING_TTL: intStr(300, 10),
  GLPI_DEFAULT_FOLLOWUP_PRIVATE: boolStr(false),

  // --- Serveur MCP & personnalisation (multi-utilisateur HTTP par défaut) ---
  MCP_SERVER_NAME: z.string().optional().default("glpia"),
  MCP_INSTRUCTIONS: z.string().optional().default(""),
  MCP_TRANSPORT: z.enum(["stdio", "httpStream"]).default("httpStream"),
  // Écoute locale par défaut (127.0.0.1) ; passer 0.0.0.0 en Docker/LAN si souhaité.
  MCP_HTTP_HOST: z.string().default("127.0.0.1"),
  MCP_HTTP_PORT: intStr(8443, 1),
  MCP_HTTP_ENDPOINT: z.string().default("/mcp"),
  MCP_HTTP_STATELESS: boolStr(false),
  MCP_AUTH_TOKEN: z.string().optional().default(""),
  MCP_MAX_SCOPES: intStr(200, 1),
  MCP_SCOPE_IDLE_TTL: intStr(1_800, 0),
  MCP_ENABLED_TOOL_GROUPS: csvList([...ALL_TOOL_GROUPS]),
  MCP_DISABLED_TOOLS: csvList([]),
  MCP_EXPOSE_RESOURCES: boolStr(true),

  // --- Périmètre applicatif ---
  GLPI_CARLOVERS_CATEGORY_ID: z.string().optional().default(""),

  // --- Événements & persistance ---
  GLPI_DATA_DIR: z.string().default("./data"),
  GLPI_EVENT_POLL_INTERVAL: intStr(0, 0),
  GLPI_EVENT_LOOKBACK: intStr(60, 0),
  GLPI_EVENT_POLL_LIMIT: intStr(200, 1),
  GLPI_EVENT_PRUNE_DAYS: intStr(7, 1),

  // --- Journalisation ---
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
});

export interface ResolvedConfig {
  glpi: {
    url: string;
    version: "10" | "11";
    apiPrefix: string;
    authMode: "per-user-header";
    appToken: string;
    verifyTls: boolean;
    timeoutMs: number;
    autoElevateProfile: boolean;
    profilePreference: string[];
    activeEntityId: number | null;
    activeEntityRecursive: boolean;
    cacheTtlSec: number;
    cacheMaxEntries: number;
    configured: boolean;
  };
  service: {
    nameCacheTtlSec: number;
    stripHtml: boolean;
    includeRaw: boolean;
    defaultLimit: number;
    maxLimit: number;
    carloversCategoryId: number | null;
  };
  writes: {
    readOnly: boolean;
    hideWriteToolsInReadOnly: boolean;
    pendingTtlSec: number;
    defaultFollowupPrivate: boolean;
  };
  mcp: {
    serverName: string;
    instructions: string;
    transport: "stdio" | "httpStream";
    httpHost: string;
    httpPort: number;
    httpEndpoint: string;
    httpStateless: boolean;
    authToken: string;
    maxScopes: number;
    scopeIdleTtlSec: number;
    enabledToolGroups: ToolGroup[];
    disabledTools: string[];
    exposeResources: boolean;
  };
  events: {
    dataDir: string;
    pollIntervalSec: number;
    lookbackSec: number;
    pollLimit: number;
    pruneDays: number;
  };
  logLevel: "debug" | "info" | "warn" | "error";
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ResolvedConfig {
  const parsed = RawConfigSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`Configuration GLPIA invalide :\n${details}`);
  }
  const c = parsed.data;
  const apiPrefix =
    c.GLPI_API_PREFIX.trim() !== ""
      ? (c.GLPI_API_PREFIX.trim().startsWith("/")
          ? c.GLPI_API_PREFIX.trim()
          : `/${c.GLPI_API_PREFIX.trim()}`
        ).replace(/\/+$/, "")
      : c.GLPI_VERSION === "11"
        ? "/api.php/v1"
        : "/apirest.php";

  const hasAppToken = c.GLPI_APP_TOKEN.trim().length > 0;
  // En mode multi-utilisateur, le serveur est configuré dès que GLPI_URL et GLPI_APP_TOKEN sont fournis.
  // Chaque utilisateur fournit son propre user_token dans les en-têtes HTTP du frontend.
  const configured = hasAppToken;

  // Si GLPI_ACTIVE_ENTITY_ID n'est pas fourni du tout, on garde le comportement GLPI par défaut (0 = Entité racine).
  const activeEntityId =
    env["GLPI_ACTIVE_ENTITY_ID"] === undefined || env["GLPI_ACTIVE_ENTITY_ID"].trim() === ""
      ? 0
      : c.GLPI_ACTIVE_ENTITY_ID;

  const validGroups = new Set<string>(ALL_TOOL_GROUPS);
  const enabledToolGroups = c.MCP_ENABLED_TOOL_GROUPS.map((g) => g.toLowerCase()).filter(
    (g): g is ToolGroup => validGroups.has(g),
  );
  const finalGroups: ToolGroup[] =
    enabledToolGroups.length > 0 ? enabledToolGroups : [...ALL_TOOL_GROUPS];

  const maxLimit = Math.max(1, c.GLPI_MAX_LIMIT);
  const defaultLimit = Math.min(maxLimit, Math.max(1, c.GLPI_DEFAULT_LIMIT));

  return {
    glpi: {
      url: c.GLPI_URL.replace(/\/+$/, ""),
      version: c.GLPI_VERSION,
      apiPrefix,
      authMode: "per-user-header",
      appToken: c.GLPI_APP_TOKEN.trim(),
      verifyTls: c.GLPI_VERIFY_TLS,
      timeoutMs: c.GLPI_TIMEOUT_MS,
      autoElevateProfile: c.GLPI_AUTO_ELEVATE_PROFILE,
      profilePreference: c.GLPI_PROFILE_PREFERENCE,
      activeEntityId,
      activeEntityRecursive: c.GLPI_ACTIVE_ENTITY_RECURSIVE,
      cacheTtlSec: c.GLPI_CACHE_TTL,
      cacheMaxEntries: c.GLPI_CACHE_MAX_ENTRIES,
      configured,
    },
    service: {
      nameCacheTtlSec: c.GLPI_NAME_CACHE_TTL,
      stripHtml: c.GLPI_STRIP_HTML,
      includeRaw: c.GLPI_INCLUDE_RAW,
      defaultLimit,
      maxLimit,
      carloversCategoryId:
        c.GLPI_CARLOVERS_CATEGORY_ID.trim() !== "" && Number.isInteger(Number(c.GLPI_CARLOVERS_CATEGORY_ID))
          ? Number(c.GLPI_CARLOVERS_CATEGORY_ID)
          : null,
    },
    writes: {
      readOnly: c.GLPI_READONLY,
      hideWriteToolsInReadOnly: c.GLPI_HIDE_WRITE_TOOLS_IN_READONLY,
      pendingTtlSec: c.GLPI_PENDING_TTL,
      defaultFollowupPrivate: c.GLPI_DEFAULT_FOLLOWUP_PRIVATE,
    },
    mcp: {
      serverName: c.MCP_SERVER_NAME.trim() || "glpia",
      instructions: c.MCP_INSTRUCTIONS.trim() || DEFAULT_MCP_INSTRUCTIONS,
      transport: c.MCP_TRANSPORT,
      httpHost: c.MCP_HTTP_HOST,
      httpPort: c.MCP_HTTP_PORT,
      httpEndpoint: c.MCP_HTTP_ENDPOINT.startsWith("/")
        ? c.MCP_HTTP_ENDPOINT
        : `/${c.MCP_HTTP_ENDPOINT}`,
      httpStateless: c.MCP_HTTP_STATELESS,
      authToken: c.MCP_AUTH_TOKEN.trim(),
      maxScopes: c.MCP_MAX_SCOPES,
      scopeIdleTtlSec: c.MCP_SCOPE_IDLE_TTL,
      enabledToolGroups: finalGroups,
      disabledTools: c.MCP_DISABLED_TOOLS,
      exposeResources: c.MCP_EXPOSE_RESOURCES,
    },
    events: {
      dataDir: c.GLPI_DATA_DIR,
      pollIntervalSec: c.GLPI_EVENT_POLL_INTERVAL,
      lookbackSec: c.GLPI_EVENT_LOOKBACK,
      pollLimit: c.GLPI_EVENT_POLL_LIMIT,
      pruneDays: c.GLPI_EVENT_PRUNE_DAYS,
    },
    logLevel: c.LOG_LEVEL,
  };
}

/** Convertit une ResolvedConfig GLPIA en options pour `new GlpiClient(...)`. */
export function toGlpiClientConfig(
  cfg: ResolvedConfig,
  overrides: Partial<GlpiClientConfig> = {},
): GlpiClientConfig {
  return {
    url: cfg.glpi.url,
    version: cfg.glpi.version,
    apiPrefix: cfg.glpi.apiPrefix,
    appToken: cfg.glpi.appToken,
    verifyTls: cfg.glpi.verifyTls,
    timeoutMs: cfg.glpi.timeoutMs,
    readCacheTtlSec: cfg.glpi.cacheTtlSec,
    maxCacheEntries: cfg.glpi.cacheMaxEntries,
    autoElevateProfile: cfg.glpi.autoElevateProfile,
    profilePreference: cfg.glpi.profilePreference,
    activeEntityId: cfg.glpi.activeEntityId,
    activeEntityRecursive: cfg.glpi.activeEntityRecursive,
    ...overrides,
  };
}

/** Convertit une ResolvedConfig GLPIA en options pour `new GlpiService(...)`. */
export function toGlpiServiceOptions(
  cfg: ResolvedConfig,
  overrides: Partial<GlpiServiceOptions> = {},
): GlpiServiceOptions {
  return {
    nameCacheTtlSec: cfg.service.nameCacheTtlSec,
    stripHtml: cfg.service.stripHtml,
    includeRaw: cfg.service.includeRaw,
    defaultLimit: cfg.service.defaultLimit,
    maxLimit: cfg.service.maxLimit,
    readOnly: cfg.writes.readOnly,
    ...overrides,
  };
}

/** Vue publique (sans aucun secret) de la configuration effective du serveur MCP. */
export function publicConfigView(cfg: ResolvedConfig): Record<string, unknown> {
  return {
    glpi: {
      url: cfg.glpi.url,
      version: cfg.glpi.version,
      api_prefix: cfg.glpi.apiPrefix,
      auth_mode: cfg.glpi.authMode,
      verify_tls: cfg.glpi.verifyTls,
      timeout_ms: cfg.glpi.timeoutMs,
      auto_elevate_profile: cfg.glpi.autoElevateProfile,
      profile_preference: cfg.glpi.profilePreference,
      active_entity_id: cfg.glpi.activeEntityId,
      active_entity_recursive: cfg.glpi.activeEntityRecursive,
      cache_ttl_sec: cfg.glpi.cacheTtlSec,
      cache_max_entries: cfg.glpi.cacheMaxEntries,
      configured: cfg.glpi.configured,
      has_app_token: cfg.glpi.appToken.length > 0,
    },
    service: {
      name_cache_ttl_sec: cfg.service.nameCacheTtlSec,
      strip_html: cfg.service.stripHtml,
      include_raw: cfg.service.includeRaw,
      default_limit: cfg.service.defaultLimit,
      max_limit: cfg.service.maxLimit,
    },
    writes: {
      read_only: cfg.writes.readOnly,
      hide_write_tools_in_readonly: cfg.writes.hideWriteToolsInReadOnly,
      pending_ttl_sec: cfg.writes.pendingTtlSec,
      default_followup_private: cfg.writes.defaultFollowupPrivate,
      frontend_readonly_override_supported: true,
    },
    mcp: {
      server_name: cfg.mcp.serverName,
      transport: cfg.mcp.transport,
      http_host: cfg.mcp.httpHost,
      http_port: cfg.mcp.httpPort,
      http_endpoint: cfg.mcp.httpEndpoint,
      http_stateless: cfg.mcp.httpStateless,
      auth_enabled: cfg.mcp.authToken.length > 0,
      max_scopes: cfg.mcp.maxScopes,
      scope_idle_ttl_sec: cfg.mcp.scopeIdleTtlSec,
      enabled_tool_groups: cfg.mcp.enabledToolGroups,
      disabled_tools: cfg.mcp.disabledTools,
      expose_resources: cfg.mcp.exposeResources,
    },
    events: {
      data_dir: cfg.events.dataDir,
      poll_interval_sec: cfg.events.pollIntervalSec,
      lookback_sec: cfg.events.lookbackSec,
      poll_limit: cfg.events.pollLimit,
      prune_days: cfg.events.pruneDays,
    },
    log_level: cfg.logLevel,
  };
}
