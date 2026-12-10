import { Agent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from "undici";
import type { ResolvedConfig } from "../config.js";
import { GlpiError, GlpiNotConfiguredError, httpErrorFrom } from "./errors.js";

/** Plafond d'entrées du cache de lecture (vidé au-delà). */
const MAX_READ_CACHE_ENTRIES = 5000;

/**
 * Client REST GLPI générique — c'est la SEULE couche qui parle HTTP à GLPI.
 *
 * Elle isole tout le reste (MCP, service layer, événements) des détails de
 * transport : endpoints selon version (apirest.php / api.php/v1 / api.php/v2),
 * mode d'authentification (Session-Token ou OAuth2), en-têtes, gestion
 * d'erreurs. On peut remplacer cette classe par un SDK tiers sans toucher
 * au reste de l'application.
 */
export class GlpiClient {
  private readonly url: string;
  private readonly prefix: string;
  private readonly verifyTls: boolean;
  private readonly authMode: "session" | "oauth2";
  private readonly appToken: string;
  private readonly userToken: string;
  private readonly username: string;
  private readonly password: string;
  private readonly oauthClientId: string;
  private readonly oauthClientSecret: string;
  private readonly oauthTokenUrl: string;
  private readonly cacheTtlMs: number;
  private timeoutMs = 15000;

  private sessionToken: string | null = null;
  private accessToken: string | null = null;
  /** Profil GLPI à activer après initSession (droits admin requis pour la search). */
  private profileElevated = false;
  /** Cache des lectures (getItem/getSubItems/listSearchOptions), par requête. */
  private readCache = new Map<string, { at: number; value: unknown }>();
  private readonly insecureDispatcher?: Agent;

  constructor(cfg: ResolvedConfig, overrides?: { userToken?: string }) {
    this.url = cfg.glpi.url;
    this.prefix = cfg.glpi.apiPrefix;
    this.verifyTls = cfg.glpi.verifyTls;
    this.authMode = cfg.glpi.authMode;
    this.cacheTtlMs = Math.max(0, cfg.glpi.readCacheTtlSec) * 1000;
    this.appToken = cfg.env.GLPI_APP_TOKEN;
    this.userToken =
      overrides?.userToken !== undefined ? overrides.userToken : cfg.env.GLPI_USER_TOKEN;
    this.username = cfg.env.GLPI_USERNAME;
    this.password = cfg.env.GLPI_PASSWORD;
    this.oauthClientId = cfg.env.GLPI_OAUTH_CLIENT_ID;
    this.oauthClientSecret = cfg.env.GLPI_OAUTH_CLIENT_SECRET;
    this.oauthTokenUrl = cfg.env.GLPI_OAUTH_TOKEN_URL;
    if (!this.verifyTls && this.url.startsWith("https://")) {
      this.insecureDispatcher = new Agent({ connect: { rejectUnauthorized: false } });
    }
  }

  get configured(): boolean {
    if (this.authMode === "oauth2") {
      return Boolean(this.oauthClientId && this.oauthClientSecret);
    }
    return Boolean(this.appToken && (this.userToken || (this.username && this.password)));
  }

  get hasAppToken(): boolean {
    return Boolean(this.appToken);
  }

  get hasUserToken(): boolean {
    return Boolean(this.userToken);
  }

  private endpoint(path: string): string {
    return `${this.url}${this.prefix}/${path.replace(/^\/+/, "")}`;
  }

  /** Obtient un jeton d'accès avant chaque requête authentifiée. */
  private async ensureAuth(): Promise<void> {
    if (this.authMode === "session") {
      if (!this.sessionToken) {
        await this.initSession();
      }
    } else if (!this.accessToken) {
      await this.fetchOAuthToken();
    }
  }

  private async initSession(): Promise<void> {
    if (!this.userToken && !(this.username && this.password)) {
      throw new GlpiNotConfiguredError(
        "Aucun identifiant utilisateur GLPI fourni (définir GLPI_USER_TOKEN, GLPI_USERNAME/GLPI_PASSWORD, ou transmettre la clé user_token via l'en-tête HTTP LibreChat).",
      );
    }

    const authHeader =
      this.userToken.length > 0
        ? `user_token ${this.userToken}`
        : `Basic ${Buffer.from(`${this.username}:${this.password}`).toString("base64")}`;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: authHeader,
    };
    if (this.appToken) headers["App-Token"] = this.appToken;

    const res = await this.raw("POST", "initSession", { headers });
    const text = await res.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    if (!res.ok) {
      throw httpErrorFrom(res.status, data);
    }
    const token =
      data && typeof data === "object" && !Array.isArray(data)
        ? (data as { session_token?: string }).session_token
        : undefined;
    if (!token) {
      throw new GlpiError(
        "GLPI_AUTH_FAILED",
        "GLPI n'a pas retourné de session_token",
        res.status,
        data,
      );
    }
    this.sessionToken = token;
    this.profileElevated = false;
  }

  /**
   * Active le profil le plus privilégié de la session (ex. "Admin") et
   * l'entité racine récursive. Nécessaire car GLPI démarre parfois sur un
   * profil Self-Service sans droits de recherche.
   */
  async elevateProfile(): Promise<void> {
    if (this.profileElevated || !this.sessionToken) return;
    try {
      const profiles = await this.request<{ myprofiles?: Array<{ id: number; name: string }> }>(
        "GET", "getMyProfiles", { skipAuth: true },
      );
      const list = profiles?.myprofiles ?? [];
      // Priorité heuristique : Super-Admin > Admin > tout le reste.
      const pick =
        list.find((p) => /super.?admin/i.test(p.name)) ??
        list.find((p) => /^admin/i.test(p.name)) ??
        list[list.length - 1];
      if (pick) {
        await this.request("POST", "changeActiveProfile", {
          skipAuth: true,
          body: { profiles_id: pick.id },
        }).catch(() => undefined);
      }
      await this.request("POST", "changeActiveEntities", {
        skipAuth: true,
        body: { entities_id: 0, is_recursive: true },
      }).catch(() => undefined);
      this.profileElevated = true;
    } catch {
      /* best effort : la session reste telle quelle */
    }
  }

  private async fetchOAuthToken(): Promise<void> {
    const tokenUrl =
      this.oauthTokenUrl ||
      `${this.url}/index.php/api/oauth/token` ||
      `${this.url}/api/oauth/token`;
    const params = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: this.oauthClientId,
      client_secret: this.oauthClientSecret,
    });
    const res = await fetch(tokenUrl, {
      method: "POST",
      body: params,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      redirect: "follow",
    });
    if (!res.ok) {
      throw new GlpiError("GLPI_OAUTH_FAILED", `OAuth2 échec HTTP ${res.status}`, res.status);
    }
    const data = (await res.json()) as { access_token?: string };
    if (!data.access_token) {
      throw new GlpiError("GLPI_OAUTH_FAILED", "Pas d'access_token OAuth2");
    }
    this.accessToken = data.access_token;
  }

  private async raw(
    method: string,
    path: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const url = path.startsWith("http") ? path : this.endpoint(path);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      if (this.insecureDispatcher && url.startsWith("https://")) {
        return (await undiciFetch(url, {
          ...(init as UndiciRequestInit),
          method,
          signal: ctrl.signal,
          dispatcher: this.insecureDispatcher,
        })) as unknown as Response;
      }
      return await fetch(url, { method, ...init, signal: ctrl.signal });
    } catch (e) {
      if (e instanceof Error && e.name === "AbortError") {
        throw new GlpiError("GLPI_TIMEOUT", `Délai dépassé (${this.timeoutMs}ms) pour ${method} ${path}`);
      }
      throw new GlpiError("GLPI_NETWORK", `Erreur réseau GLPI : ${(e as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Requête authentifiée avec en-têtes GLPI et parsing d'erreurs. */
  private async request<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    opts: { params?: URLSearchParams; body?: unknown; skipAuth?: boolean } = {},
  ): Promise<T> {
    if (!opts.skipAuth) {
      await this.ensureAuth();
      await this.elevateProfile();
    }

    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.authMode === "session") {
      if (this.sessionToken) headers["Session-Token"] = this.sessionToken;
      if (this.appToken) headers["App-Token"] = this.appToken;
    } else if (this.accessToken) {
      headers["Authorization"] = `Bearer ${this.accessToken}`;
    }

    let body: string | FormData | undefined;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.body);
    }

    const qs = opts.params ? `?${opts.params.toString()}` : "";
    const res = await this.raw(method, `${path}${qs}`, { headers, body });

    // Une 401 en session peut venir d'une session expirée : on retente une fois.
    if (
      res.status === 401 &&
      !opts.skipAuth &&
      this.authMode === "session" &&
      this.sessionToken
    ) {
      this.sessionToken = null;
      await this.ensureAuth();
      const h2: Record<string, string> = { Accept: "application/json" };
      if (this.sessionToken) h2["Session-Token"] = this.sessionToken;
      if (this.appToken) h2["App-Token"] = this.appToken;
      const res2 = await this.raw(method, `${path}${qs}`, {
        headers: h2,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
      if (res2.ok) {
        return res2.status === 204 ? (undefined as unknown as T) : ((await res2.json()) as T);
      }
      throw httpErrorFrom(res2.status, await safeJson(res2));
    }

    if (!res.ok) {
      const detail = await safeJson(res);
      throw httpErrorFrom(res.status, detail);
    }
    if (res.status === 204) return undefined as unknown as T;
    const text = await res.text();
    if (!text) return undefined as unknown as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as unknown as T;
    }
  }

  // ===== API brutes exposées à la service layer =====

  /**
   * Session GLPI complète de l'utilisateur connecté : identité, profil actif,
   * entité active, droits, préférences. C'est la source la plus fiable pour
   * savoir QUI est connecté sur QUELLE instance.
   */
  getFullSession(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("GET", "getFullSession");
  }

  /** Profils disponibles pour l'utilisateur connecté (avec leurs entités). */
  getMyProfiles(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("GET", "getMyProfiles");
  }

  /** Entités visibles par l'utilisateur connecté. */
  getMyEntities(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("GET", "getMyEntities");
  }

  /** Configuration GLPI brute (getGlpiConfig) : nom de l'app, préférences globales. */
  getGlpiConfig(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("GET", "getGlpiConfig");
  }

  /** Liste complète d'un itemtype (`GET /<Itemtype>`), sans filtre. */
  getAllItems(itemtype: string): Promise<Array<Record<string, unknown>>> {
    return this.request<Array<Record<string, unknown>>>("GET", itemtype);
  }

  /**
   * Nombre total d'éléments d'un itemtype, lu sur `totalcount` d'une recherche
   * vide (range 0-0 : aucune ligne rapatriée). `null` si l'instance ne répond
   * pas de totalcount (droits insuffisants, itemtype absent).
   */
  async countItems(itemtype: string): Promise<number | null> {
    try {
      const r = await this.request<{ totalcount?: number }>("GET", `search/${itemtype}`, {
        params: new URLSearchParams({ range: "0-0" }),
      });
      const n = Number(r?.totalcount);
      return Number.isFinite(n) ? n : null;
    } catch {
      return null;
    }
  }

  /**
   * Évite de rejouer une lecture identique (mêmes endpoint/paramètres) dans la
   * fenêtre de TTL. La valeur est CLONÉE à l'écriture et à la lecture : les
   * appelants enrichissent les objets en place, sans quoi le cache serait
   * pollué par leurs modifications.
   */
  private cacheGet<T>(key: string): T | undefined {
    if (this.cacheTtlMs <= 0) return undefined;
    const hit = this.readCache.get(key);
    if (!hit) return undefined;
    if (Date.now() - hit.at >= this.cacheTtlMs) {
      this.readCache.delete(key);
      return undefined;
    }
    return structuredClone(hit.value) as T;
  }

  private cacheSet(key: string, value: unknown): void {
    if (this.cacheTtlMs <= 0) return;
    if (this.readCache.size >= MAX_READ_CACHE_ENTRIES) this.readCache.clear();
    this.readCache.set(key, { at: Date.now(), value: structuredClone(value) });
  }

  /**
   * Toute écriture invalide l'ensemble du cache : le serveur vient de changer
   * d'état, une lecture en cache serait périmée au moment de la confirmation.
   */
  private invalidateReadCache(): void {
    this.readCache.clear();
  }

  /** Nombre d'entrées en cache (diagnostic). */
  get readCacheSize(): number {
    return this.readCache.size;
  }

  async getItem(
    itemtype: string,
    id: number,
    params?: Record<string, string | number>,
    opts: { cache?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const p = new URLSearchParams();
    if (params) for (const [k, v] of Object.entries(params)) p.set(k, String(v));
    const useCache = opts.cache !== false;
    const key = `GET ${itemtype}/${id}?${p.toString()}`;
    const cached = useCache ? this.cacheGet<Record<string, unknown>>(key) : undefined;
    if (cached !== undefined) return cached;
    const value = await this.request<Record<string, unknown>>("GET", `${itemtype}/${id}`, { params: p });
    if (useCache) this.cacheSet(key, value);
    return value;
  }

  async getSubItems(
    itemtype: string,
    id: number,
    subitemtype: string,
    params?: Record<string, string | number>,
    opts: { cache?: boolean } = {},
  ): Promise<Array<Record<string, unknown>>> {
    const p = new URLSearchParams();
    if (params) for (const [k, v] of Object.entries(params)) p.set(k, String(v));
    const useCache = opts.cache !== false;
    const key = `GET ${itemtype}/${id}/${subitemtype}?${p.toString()}`;
    const cached = useCache ? this.cacheGet<Array<Record<string, unknown>>>(key) : undefined;
    if (cached !== undefined) return cached;
    const r = await this.request<Array<Record<string, unknown>>>(
      "GET",
      `${itemtype}/${id}/${subitemtype}`,
      { params: p },
    );
    const rows = Array.isArray(r) ? r : [r];
    if (useCache) this.cacheSet(key, rows);
    return rows;
  }

  async listSearchOptions(itemtype: string): Promise<Record<string, { id?: number; name?: string; field?: string; uid?: string }>> {
    const key = `GET listSearchOptions/${itemtype}`;
    const cached = this.cacheGet<Record<string, { id?: number; name?: string; field?: string; uid?: string }>>(key);
    if (cached !== undefined) return cached;
    const r = await this.request<Record<string, { id?: number; name?: string; field?: string; uid?: string }>>(
      "GET",
      `listSearchOptions/${itemtype}`,
      { params: new URLSearchParams({ raw: "1" }) },
    );
    const value = r || {};
    this.cacheSet(key, value);
    return value;
  }

  async search(
    itemtype: string,
    criteria: Array<{ field: number; searchtype: string; value: string; link?: "AND" | "OR" | "AND NOT" | "OR NOT" }>,
    opts: { forcedisplay?: number[]; range?: string; sort?: number; order?: "ASC" | "DESC"; metacriteria?: unknown[] } = {},
  ): Promise<Array<Record<string, unknown>>> {
    const p = new URLSearchParams();
    criteria.forEach((c, i) => {
      p.set(`criteria[${i}][field]`, String(c.field));
      p.set(`criteria[${i}][searchtype]`, c.searchtype);
      p.set(`criteria[${i}][value]`, c.value);
      if (c.link && i > 0) p.set(`criteria[${i}][link]`, c.link);
    });
    (opts.forcedisplay ?? []).forEach((f, i) => p.set(`forcedisplay[${i}]`, String(f)));
    if (opts.range) p.set("range", opts.range);
    if (opts.sort !== undefined) p.set("sort", String(opts.sort));
    if (opts.order) p.set("order", opts.order);
    if (opts.metacriteria?.length) {
      opts.metacriteria.forEach((mc, i) => p.set(`metacriteria[${i}]`, JSON.stringify(mc)));
    }
    const r = await this.request<{ data?: Array<Record<string, unknown>> }>("GET", `search/${itemtype}`, { params: p });
    return Array.isArray(r) ? r : r?.data ?? [];
  }

  async addItem(itemtype: string, items: Array<Record<string, unknown>>): Promise<Array<{ id: number }>> {
    // GLPI exige que le corps soit enveloppé dans `input` : un tableau nu est
    // rejeté (HTTP 400 ERROR_BAD_ARRAY « Le paramètre input doit être un tableau
    // d'objets »). Vérifié sur GLPI 11.0.11 (instance de test du homelab) et
    // valable pour GLPI 10.
    const r = await this.request<Array<{ id: number }>>("POST", `${itemtype}`, { body: { input: items } });
    this.invalidateReadCache();
    return r;
  }

  async updateItem(itemtype: string, id: number, fields: Record<string, unknown>): Promise<{ id: number }> {
    const r = await this.request<{ id: number }>("PUT", `${itemtype}/${id}`, { body: { input: fields } });
    this.invalidateReadCache();
    return r;
  }

  async deleteItem(itemtype: string, id: number, purge = false): Promise<unknown> {
    const p = new URLSearchParams({ force_purge: purge ? "1" : "0" });
    const r = await this.request("DELETE", `${itemtype}/${id}`, { params: p });
    this.invalidateReadCache();
    return r;
  }

  async uploadDocument(name: string, filename: string): Promise<{ id: number }> {
    const form = new FormData();
    const blob = new Blob([Buffer.alloc(0)]);
    form.append("uploadManifest", JSON.stringify([{ name, _filename: [filename] }]));
    // L'upload réel nécessite le flux du fichier ; garde structurelle pour l'API.
    const headers: Record<string, string> = {};
    if (this.authMode === "session") {
      if (this.sessionToken) headers["Session-Token"] = this.sessionToken;
      if (this.appToken) headers["App-Token"] = this.appToken;
    }
    const res = await this.raw("POST", `${this.prefix}/Document`, { body: form, headers: {} });
    if (!res.ok) throw httpErrorFrom(res.status, await safeJson(res));
    const d = (await res.json()) as { id?: number };
    return { id: d.id ?? 0 };
  }

  /** Déconnecte / invalide la session courante (utilisé à l'arrêt propre). */
  async killSession(): Promise<void> {
    if (this.authMode === "session" && this.sessionToken) {
      try {
        await this.request("GET", "killSession", { skipAuth: true });
      } catch {
        /* best effort */
      }
      this.sessionToken = null;
    }
  }
}

async function safeJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}
