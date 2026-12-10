import { createHash, timingSafeEqual } from "node:crypto";
import type http from "node:http";
import { GlpiClient, GlpiService } from "@pablo/glpi-api";
import {
  toGlpiClientConfig,
  toGlpiServiceOptions,
  type ResolvedConfig,
} from "../config.js";
import { ApprovalStore } from "./approval.js";

export interface McpAuthSession extends Record<string, unknown> {
  authenticated?: boolean;
  glpiUserToken?: string;
}

export interface SessionScope {
  client: GlpiClient;
  service: GlpiService;
  approval: ApprovalStore;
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
 * - Toujours accepté sur X-GLPI-User-Token / User-Token.
 * - Accepté sur Authorization (Bearer / user_token / brut) et X-API-Key lorsque
 *   MCP_AUTH_TOKEN n'est pas configuré (usage classique LibreChat "clé par utilisateur").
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
 * Construit la fonction `authenticate` FastMCP pour le transport HTTP Stream / SSE.
 * - Si `MCP_AUTH_TOKEN` est défini : exige un jeton Bearer / X-API-Key valide (401 sinon),
 *   tout en acceptant un éventuel `X-GLPI-User-Token` / `User-Token`.
 * - Si `MCP_AUTH_TOKEN` est vide et `GLPI_USER_TOKEN_FROM_HEADER=true` : accepte toutes les
 *   connexions (pas de 401 sur initialize/tools/list) et propage le `glpiUserToken`
 *   éventuellement envoyé par LibreChat UI via Bearer / X-API-Key / X-GLPI-User-Token.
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
      const glpiUserToken = cfg.glpi.userTokenFromHeader
        ? extractGlpiUserToken(req, { allowBearerAndApiKey: false })
        : "";
      return {
        authenticated: true,
        ...(glpiUserToken ? { glpiUserToken } : {}),
      };
    };
  }

  if (!cfg.glpi.userTokenFromHeader) return undefined;

  return async (req?: http.IncomingMessage): Promise<McpAuthSession> => {
    if (!req) return { authenticated: true };
    const glpiUserToken = extractGlpiUserToken(req, { allowBearerAndApiKey: true });
    return {
      authenticated: true,
      ...(glpiUserToken ? { glpiUserToken } : {}),
    };
  };
}

/**
 * Isole les sessions GLPI, caches de lecture et approbations en attente par
 * jeton utilisateur GLPI (multi-utilisateur LibreChat).
 */
export class ScopeManager {
  private readonly scopes = new Map<string, SessionScope>();
  private readonly maxScopes: number;

  constructor(
    private readonly cfg: ResolvedConfig,
    readonly defaultScope: SessionScope,
    maxScopes?: number,
  ) {
    this.maxScopes = Math.max(1, maxScopes ?? cfg.mcp.maxScopes);
  }

  get size(): number {
    return this.scopes.size;
  }

  resolve(session?: McpAuthSession): SessionScope {
    if (!this.cfg.glpi.userTokenFromHeader) {
      return this.defaultScope;
    }
    const token = typeof session?.glpiUserToken === "string" ? cleanToken(session.glpiUserToken) : "";
    if (!token) {
      return this.defaultScope;
    }

    const key = createHash("sha256").update(token, "utf8").digest("hex");
    const existing = this.scopes.get(key);
    if (existing) {
      // LRU refresh
      this.scopes.delete(key);
      this.scopes.set(key, existing);
      return existing;
    }

    if (this.scopes.size >= this.maxScopes) {
      const oldestKey = this.scopes.keys().next().value;
      if (oldestKey !== undefined) {
        const evicted = this.scopes.get(oldestKey);
        this.scopes.delete(oldestKey);
        void evicted?.client.killSession().catch(() => undefined);
      }
    }

    const client = new GlpiClient(toGlpiClientConfig(this.cfg, { userToken: token }));
    const service = new GlpiService(client, toGlpiServiceOptions(this.cfg));
    const approval = new ApprovalStore(this.cfg.writes.pendingTtlSec);
    const created: SessionScope = { client, service, approval };
    this.scopes.set(key, created);
    return created;
  }

  async closeAll(): Promise<void> {
    const clients = [this.defaultScope.client, ...[...this.scopes.values()].map((s) => s.client)];
    this.scopes.clear();
    await Promise.all(clients.map((c) => c.killSession().catch(() => undefined)));
  }
}
