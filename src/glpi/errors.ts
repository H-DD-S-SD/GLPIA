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
    this.name = "GlpiNotConfiguredError";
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

/** Convertit un code de statut HTTP + corps en GlpiError lisible. */
export function httpErrorFrom(status: number, body: unknown): GlpiError {
  if (status === 401 || status === 403) {
    return new GlpiAuthError(`GLPI a refusé l'authentification (HTTP ${status})`, status, body);
  }
  if (status === 404) {
    return new NotFoundError("Ressource introuvable dans GLPI", body);
  }
  if (status === 400) {
    return new GlpiValidationError("Requête rejetée par GLPI (HTTP 400)", body);
  }
  const msg = `Erreur GLPI HTTP ${status}`;
  return new GlpiError("GLPI_HTTP_ERROR", msg, status, body);
}
