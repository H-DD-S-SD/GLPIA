import "dotenv/config";
import { z } from "zod";

/** Modes d'authentification GLPI supportés. */
export type GlpiApiVersion = "10" | "11";
export type GlpiAuthMode =
  | "session" // AppToken + UserToken (ou login/mdp) -> SessionToken (GLPI 10 / GLPI 11 v1)
  | "oauth2"; // Client credentials -> Bearer (GLPI 11 v2)

const Bool = (def: boolean) =>
  z
    .string()
    .optional()
    .default(def ? "true" : "false")
    .transform((v) => v === "true" || v === "1");

const EnvSchema = z.object({
  GLPI_URL: z.string().min(1).default("http://localhost"),
  GLPI_VERSION: z.enum(["10", "11"]).default("10"),
  GLPI_APP_TOKEN: z.string().default(""),
  GLPI_USER_TOKEN: z.string().default(""),
  GLPI_USERNAME: z.string().default(""),
  GLPI_PASSWORD: z.string().default(""),
  GLPI_OAUTH_CLIENT_ID: z.string().default(""),
  GLPI_OAUTH_CLIENT_SECRET: z.string().default(""),
  GLPI_OAUTH_TOKEN_URL: z.string().default(""),
  GLPI_API_V2: Bool(false),
  GLPI_VERIFY_TLS: Bool(false),
  MCP_TRANSPORT: z.enum(["stdio", "httpStream"]).default("stdio"),
  MCP_HTTP_PORT: z.coerce.number().int().default(8443),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  GLPI_EVENT_POLL_INTERVAL: z.coerce.number().int().min(0).default(15),
  GLPI_EVENT_LOOKBACK: z.coerce.number().int().min(0).default(30),
  GLPI_PENDING_TTL: z.coerce.number().int().min(10).default(300),
  GLPI_CACHE_TTL: z.coerce.number().int().min(0).default(30),
  GLPI_READONLY: Bool(false),
});

export type GlpiConfig = z.infer<typeof EnvSchema>;

export interface ResolvedConfig {
  env: GlpiConfig;
  glpi: {
    url: string;
    version: GlpiApiVersion;
    apiV2: boolean;
    verifyTls: boolean;
    /** Préfixe d'endpoint API REST. */
    apiPrefix: string;
    authMode: GlpiAuthMode;
    /** Durée de vie du cache de lecture (secondes) ; 0 = cache désactivé. */
    readCacheTtlSec: number;
  };
  mcp: {
    transport: "stdio" | "httpStream";
    port: number;
  };
  logger: { level: string };
  events: {
    pollIntervalSec: number;
    lookbackSec: number;
  };
  writes: {
    pendingTtlSec: number;
    readOnly: boolean;
  };
}

/**
 * Construit la configuration résolue à partir des variables d'environnement.
 * Centralise le préfixe d'endpoint selon la version GLPI :
 *   - GLPI 10      -> /apirest.php
 *   - GLPI 11 v1   -> /api.php/v1
 *   - GLPI 11 v2   -> /api.php/v2
 */
export function loadConfig(overrides: Partial<GlpiConfig> = {}): ResolvedConfig {
  const env = EnvSchema.parse({ ...process.env, ...overrides });

  // L'API « High-Level » (GLPI 11 : /api.php/v2 et /api.php/v2.3) n'est PAS
  // supportée : elle n'expose pas les routes REST legacy sur lesquelles
  // reposent tous les outils (`search/<Itemtype>`, `<Itemtype>/<id>`) et son
  // jeton OAuth2 exige une identité utilisateur (grant password /
  // authorization_code) que le client n'implémente pas (client_credentials
  // seul). Constaté sur GLPI 11.0.11 : les routes legacy rendent 401 sans
  // jeton utilisateur puis 403 ERROR_RIGHT_MISSING avec le grant password.
  // On échoue ici, explicitement, plutôt que de laisser les outils rendre des
  // résultats vides ou « undefined » sans le dire.
  if (env.GLPI_API_V2) {
    throw new Error(
      "GLPI_API_V2=1 n'est pas supporté par GLPIA : l'API HL (v2/v2.3) n'expose pas les " +
        "routes REST legacy (/search/<Itemtype>, /<Itemtype>/<id>) utilisées par tous les outils, " +
        "et son OAuth2 demande une identité utilisateur (grant password/authorization_code) que le " +
        "client n'implémente pas. Utiliser GLPI_VERSION=10 (/apirest.php) ou GLPI_VERSION=11 (/api.php/v1).",
    );
  }

  const trimmed = env.GLPI_URL.replace(/\/+$/, "");
  let apiPrefix: string;
  if (env.GLPI_VERSION === "11") {
    apiPrefix = env.GLPI_API_V2 ? "/api.php/v2" : "/api.php/v1";
  } else {
    apiPrefix = "/apirest.php";
  }

  const authMode: GlpiAuthMode =
    env.GLPI_API_V2 && env.GLPI_OAUTH_CLIENT_ID ? "oauth2" : "session";

  return {
    env,
    glpi: {
      url: trimmed,
      version: env.GLPI_VERSION as GlpiApiVersion,
      apiV2: env.GLPI_API_V2,
      verifyTls: env.GLPI_VERIFY_TLS,
      apiPrefix,
      authMode,
      readCacheTtlSec: env.GLPI_CACHE_TTL,
    },
    mcp: {
      transport: env.MCP_TRANSPORT,
      port: env.MCP_HTTP_PORT,
    },
    logger: { level: env.LOG_LEVEL },
    events: {
      pollIntervalSec: env.GLPI_EVENT_POLL_INTERVAL,
      lookbackSec: env.GLPI_EVENT_LOOKBACK,
    },
    writes: {
      pendingTtlSec: env.GLPI_PENDING_TTL,
      readOnly: env.GLPI_READONLY,
    },
  };
}
