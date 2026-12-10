/** Erreurs métier GLPI, normalisées. */
export class GlpiError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly detail?: unknown;

  constructor(code: string, message: string, status?: number, detail?: unknown) {
    super(message);
    this.name = "GlpiError";
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

export class GlpiAuthError extends GlpiError {
  constructor(message = "Échec d'authentification auprès de GLPI", status?: number, detail?: unknown) {
    super("GLPI_AUTH_FAILED", message, status, detail);
    this.name = "GlpiAuthError";
  }
}

export class GlpiNotConfiguredError extends GlpiError {
  constructor(message: string) {
    super("GLPI_NOT_CONFIGURED", message);
    this.name = "GLpiNotConfiguredError";
  }
}

export class NotFoundError extends GlpiError {
  constructor(message: string, detail?: unknown) {
    super("GLPI_NOT_FOUND", message, 404, detail);
    this.name = "NotFoundError";
  }
}

export class GlpiValidationError extends GlpiError {
  constructor(message: string, detail?: unknown) {
    super("GLPI_VALIDATION", message, 400, detail);
    this.name = "GlpiValidationError";
  }
}

function formatErrorDetail(body: unknown): string {
  if (Array.isArray(body) && body.length > 0) {
    return body
      .map((item) => (typeof item === "string" ? item.trim() : JSON.stringify(item)))
      .filter(Boolean)
      .join(" — ")
      .slice(0, 300);
  }
  if (body && typeof body === "object") {
    const rec = body as Record<string, unknown>;
    if (typeof rec["message"] === "string" && rec["message"].trim()) {
      return rec["message"].trim().slice(0, 300);
    }
    if (typeof rec["error"] === "string" && rec["error"].trim()) {
      return rec["error"].trim().slice(0, 300);
    }
  }
  if (typeof body === "string" && body.trim()) {
    return body.trim().slice(0, 300);
  }
  return "";
}

/** Convertit un code de statut HTTP + corps en GlpiError lisible. */
export function httpErrorFrom(status: number, body: unknown): GlpiError {
  const detailText = formatErrorDetail(body);
  const suffix = detailText ? ` : ${detailText}` : "";
  if (status === 401 || status === 403) {
    return new GlpiAuthError(`GLPI a refusé l'authentification (HTTP ${status})${suffix}`, status, body);
  }
  if (status === 404) {
    return new NotFoundError(`Ressource introuvable dans GLPI${suffix}`, body);
  }
  if (status === 400) {
    return new GlpiValidationError(`Requête rejetée par GLPI (HTTP 400)${suffix}`, body);
  }
  const msg = `Erreur GLPI HTTP ${status}${suffix}`;
  return new GlpiError("GLPI_HTTP_ERROR", msg, status, body);
}
