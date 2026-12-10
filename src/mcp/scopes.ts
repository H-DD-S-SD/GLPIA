import { createHash, timingSafeEqual } from "node:crypto";
import type http from "node:http";
import { GlpiClient, GlpiError, GlpiService } from "@pablo/glpi-api";
import {
  toGlpiClientConfig,
  toGlpiServiceOptions,
  type ResolvedConfig,
} from "../config.js";
import { ApprovalStore } from "./approval.js";

export interface McpAuthSession extends Record<string, unknown> {
  authenticated?: boolean;
  glpiUserToken?: string;
  /** Durcissement lecture seule demandé par le frontend (X-GLPI-Readonly / ?readonly=true). */
  readOnly?: boolean;
}

export interface SessionScope {
  client: GlpiClient;
  service: GlpiService;
  approval: ApprovalStore;
}

interface ScopedEntry {
  scope: SessionScope;
  lastUsedAt: number;
}

function safeTokenEquals(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb);
}

function headerValue(headers: http.IncomingHttpHeaders | undefined, name: string): string {
  if (!headers) return "";
  const raw = headers[name.toLowerCase()];
  if (typeof raw === "string") return raw.trim();
  if (Array.isArray(raw) && typeof raw[0] === "string") return raw[0].trim();
  return "";
}

function cleanToken(raw: string): string {
  const t = raw.trim();
  if (!t || t === "undefined" || t === "null") return "";
  return t;
}

function isTruthyFlag(raw: string): boolean {
  return ["1", "true", "yes", "on"].includes(raw.trim().toLowerCase());
}

/**
 * Indique si le mode lecture seule s'applique à cette session.
 * Le frontend peut uniquement DURCIR vers la lecture seule (jamais affaiblir GLPI_READONLY=true).
 */
export function isEffectiveReadOnly(cfg: ResolvedConfig, session?: McpAuthSession): boolean {
  return cfg.writes.readOnly || Boolean(session?.readOnly);
}

/**
 * Détecte une demande frontend de durcissement en lecture seule :
 * - En-tête `X-GLPI-Readonly: true|1|yes|on`
 * - Paramètre d'URL `?readonly=true|1` sur l'endpoint MCP (ex. `/mcp?readonly=true`)
 */
export function extractReadOnlyOverride(req: http.IncomingMessage): boolean {
  const header = headerValue(req.headers, "x-glpi-readonly");
  if (header && isTruthyFlag(header)) return true;
  if (req.url && req.url.includes("?")) {
    try {
      const url = new URL(req.url, "http://localhost");
      const param = url.searchParams.get("readonly");
      if (param && isTruthyFlag(param)) return true;
    } catch {
      /* URL malformée ignorée */
    }
  }
  return false;
}

/** Extrait un jeton Bearer ou X-API-Key pour l'authentification MCP_AUTH_TOKEN. */
export function extractBearerOrApiKey(req: http.IncomingMessage): string {
  const auth = headerValue(req.headers, "authorization");
  if (auth) {
    const m = /^Bearer\s+(.+)$/i.exec(auth);
    if (m?.[1]) return cleanToken(m[1]);
  }
  const apiKey = headerValue(req.headers, "x-api-key");
  if (apiKey) return cleanToken(apiKey);
  return "";
}

/**
 * Extrait un GLPI user_token transmis par un client HTTP (ex. LibreChat UI -> API Key).
 * - Toujours accepté sur `X-GLPI-User-Token` / `User-Token`.
 * - Accepté sur `Authorization` (`Bearer <tok>`, `user_token <tok>` ou brut) et `X-API-Key`
 *   lorsque `MCP_AUTH_TOKEN` n'est pas configuré (usage classique LibreChat "clé par utilisateur").
 */
export function extractGlpiUserToken(
  req: http.IncomingMessage,
  opts: { allowBearerAndApiKey: boolean },
): string {
  const explicit =
    cleanToken(headerValue(req.headers, "x-glpi-user-token")) ||
    cleanToken(headerValue(req.headers, "user-token"));
  if (explicit) return explicit;

  if (!opts.allowBearerAndApiKey) return "";

  const auth = headerValue(req.headers, "authorization");
  if (auth) {
    const bearer = /^Bearer\s+(.+)$/i.exec(auth);
    if (bearer?.[1]) return cleanToken(bearer[1]);
    const glpiTok = /^user_token\s+(.+)$/i.exec(auth);
    if (glpiTok?.[1]) return cleanToken(glpiTok[1]);
    if (!/\s/.test(auth) && !/^Basic$/i.test(auth)) {
      return cleanToken(auth);
    }
  }

  const apiKey = cleanToken(headerValue(req.headers, "x-api-key"));
  if (apiKey) return apiKey;

  return "";
}

/**
 * Construit la fonction `authenticate` FastMCP pour le transport HTTP Stream / SSE (multi-utilisateur natif).
 * - Si `MCP_AUTH_TOKEN` est défini : exige un jeton Bearer / X-API-Key valide (401 sinon),
 *   tout en acceptant `X-GLPI-User-Token` / `User-Token` et `X-GLPI-Readonly` / `?readonly=true`.
 * - Si `MCP_AUTH_TOKEN` est vide : accepte les connexions (pas de 401 sur initialize/tools/list/glpi://config)
 *   et propage le `glpiUserToken` personnel ainsi que l'option `readOnly` envoyés par le frontend.
 */
export function createHttpAuthenticator(
  cfg: ResolvedConfig,
): ((req?: http.IncomingMessage) => Promise<McpAuthSession | undefined>) | undefined {
  if (cfg.mcp.transport !== "httpStream") return undefined;

  if (cfg.mcp.authToken) {
    return async (req?: http.IncomingMessage): Promise<McpAuthSession | undefined> => {
      if (!req) return undefined;
      const token = extractBearerOrApiKey(req);
      if (!token || !safeTokenEquals(token, cfg.mcp.authToken)) {
        return undefined;
      }
      const glpiUserToken = extractGlpiUserToken(req, { allowBearerAndApiKey: false });
      const readOnly = extractReadOnlyOverride(req);
      return {
        authenticated: true,
        ...(glpiUserToken ? { glpiUserToken } : {}),
        ...(readOnly ? { readOnly: true } : {}),
      };
    };
  }

  return async (req?: http.IncomingMessage): Promise<McpAuthSession> => {
    if (!req) return { authenticated: true };
    const glpiUserToken = extractGlpiUserToken(req, { allowBearerAndApiKey: true });
    const readOnly = extractReadOnlyOverride(req);
    return {
      authenticated: true,
      ...(glpiUserToken ? { glpiUserToken } : {}),
      ...(readOnly ? { readOnly: true } : {}),
    };
  };
}

/**
 * Isole les sessions GLPI, caches de lecture et approbations en attente par
 * jeton utilisateur GLPI (architecture multi-utilisateur sans compte de service),
 * avec éviction LRU (`MCP_MAX_SCOPES`) et expiration d'inactivité (`MCP_SCOPE_IDLE_TTL`).
 */
export class ScopeManager {
  private readonly scopes = new Map<string, ScopedEntry>();
  private readonly maxScopes: number;
  private readonly idleTtlMs: number;
  private readonly now: () => number;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly cfg: ResolvedConfig,
    readonly defaultScope: SessionScope,
    opts?: number | { maxScopes?: number; idleTtlSec?: number; now?: () => number },
  ) {
    const resolvedOpts = typeof opts === "number" ? { maxScopes: opts } : (opts ?? {});
    this.maxScopes = Math.max(1, resolvedOpts.maxScopes ?? cfg.mcp.maxScopes);
    const idleSec = resolvedOpts.idleTtlSec ?? cfg.mcp.scopeIdleTtlSec;
    this.idleTtlMs = Math.max(0, idleSec) * 1000;
    this.now = resolvedOpts.now ?? (() => Date.now());

    if (this.idleTtlMs > 0) {
      const intervalMs = Math.min(60_000, Math.max(5_000, Math.floor(this.idleTtlMs / 2)));
      this.sweepTimer = setInterval(() => this.sweepIdle(), intervalMs);
      this.sweepTimer.unref?.();
    }
  }

  get size(): number {
    this.sweepIdle();
    return this.scopes.size;
  }

  /** Ferme et évince les sessions GLPI inactives dépassant `MCP_SCOPE_IDLE_TTL`. */
  sweepIdle(): number {
    if (this.idleTtlMs <= 0 || this.scopes.size === 0) return 0;
    const cutoff = this.now() - this.idleTtlMs;
    let evicted = 0;
    for (const [key, entry] of this.scopes.entries()) {
      if (entry.lastUsedAt <= cutoff) {
        this.scopes.delete(key);
        void entry.scope.client.killSession().catch(() => undefined);
        evicted++;
      }
    }
    return evicted;
  }

  /**
   * Résout la portée associée au `user_token` de la session, ou retourne `defaultScope`
   * si aucun jeton n'a été transmis (utile pour `glpi_get_instance_info`).
   */
  resolve(session?: McpAuthSession): SessionScope {
    this.sweepIdle();
    const token = typeof session?.glpiUserToken === "string" ? cleanToken(session.glpiUserToken) : "";
    if (!token) {
      return this.defaultScope;
    }

    const key = createHash("sha256").update(token, "utf8").digest("hex");
    const existing = this.scopes.get(key);
    if (existing) {
      // LRU refresh + mise à jour de l'horodatage d'activité
      existing.lastUsedAt = this.now();
      this.scopes.delete(key);
      this.scopes.set(key, existing);
      return existing.scope;
    }

    if (this.scopes.size >= this.maxScopes) {
      const oldestKey = this.scopes.keys().next().value;
      if (oldestKey !== undefined) {
        const evicted = this.scopes.get(oldestKey);
        this.scopes.delete(oldestKey);
        void evicted?.scope.client.killSession().catch(() => undefined);
      }
    }

    const client = new GlpiClient(toGlpiClientConfig(this.cfg, { userToken: token }));
    const service = new GlpiService(client, toGlpiServiceOptions(this.cfg));
    const approval = new ApprovalStore(this.cfg.writes.pendingTtlSec);
    const created: SessionScope = { client, service, approval };
    this.scopes.set(key, { scope: created, lastUsedAt: this.now() });
    return created;
  }

  /**
   * Exige un `user_token` personnel pour tout appel aux données GLPI.
   * Lève `GlpiError("MISSING_USER_TOKEN", ..., 401)` si l'utilisateur n'a pas encore
   * saisi sa clé API GLPI dans le frontend MCP.
   */
  requireUserScope(session?: McpAuthSession): SessionScope {
    const token = typeof session?.glpiUserToken === "string" ? cleanToken(session.glpiUserToken) : "";
    if (!token) {
      throw new GlpiError(
        "MISSING_USER_TOKEN",
        "Clé API utilisateur GLPI (user_token) requise : renseignez votre clé API personnelle GLPI (Préférences > Accès distant > Clé API) dans votre frontend MCP (en-tête Authorization: Bearer <user_token> ou X-GLPI-User-Token). Aucun user_token n'est stocké dans .env.",
        401,
      );
    }
    return this.resolve(session);
  }

  async closeAll(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    const clients = [this.defaultScope.client, ...[...this.scopes.values()].map((e) => e.scope.client)];
    this.scopes.clear();
    await Promise.all(clients.map((c) => c.killSession().catch(() => undefined)));
  }
}
