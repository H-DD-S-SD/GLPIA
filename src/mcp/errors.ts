import { GlpiError } from "@pablo/glpi-api";

/** Codes GLPI renvoyés quand l'en-tête App-Token est absent ou refusé. */
const APP_TOKEN_MISSING_CODES = [
  "ERROR_APP_TOKEN_PARAMETERS_MISSING",
  "ERROR_APP_TOKEN_PARAMETERS_INVALID",
  "ERROR_INVALID_APP_TOKEN",
  "ERROR_APP_TOKEN_PARAMETERS",
] as const;

export interface AppTokenDiagnostic {
  error: string;
  status: number | null;
  message: string;
  cause: string;
  fix: string[];
  glpi_error: string;
  details: unknown;
}

function flattenDetail(detail: unknown): string {
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) return detail.map((d) => String(d)).join(" — ");
  if (detail && typeof detail === "object") {
    const rec = detail as Record<string, unknown>;
    if (typeof rec["message"] === "string") return rec["message"];
    if (typeof rec["error"] === "string") return rec["error"];
    try {
      return JSON.stringify(detail);
    } catch {
      return "";
    }
  }
  return "";
}

/**
 * Reconnaît une erreur « App-Token manquant / invalide » renvoyée par GLPI et la
 * traduit en diagnostic actionnable (GPLIA n'a pas envoyé d'en-tête App-Token,
 * donc GLPI_APP_TOKEN est vide ou rejeté côté serveur).
 */
export function diagnoseAppToken(err: unknown): AppTokenDiagnostic | null {
  const code = err instanceof GlpiError ? err.code : "";
  const raw = [code, err instanceof Error ? err.message : "", flattenDetail(err instanceof GlpiError ? err.detail : undefined)]
    .filter(Boolean)
    .join(" ");
  const upper = raw.toUpperCase();

  const matched = APP_TOKEN_MISSING_CODES.find((c) => upper.includes(c));
  if (!matched) return null;

  const invalid = matched !== "ERROR_APP_TOKEN_PARAMETERS_MISSING";
  const glpiMessage = flattenDetail(err instanceof GlpiError ? err.detail : undefined) || (err instanceof Error ? err.message : String(err));

  const fix = invalid
    ? [
        "Vérifier que GLPI_APP_TOKEN contient bien le « Client API » de cette instance GLPI (Configuration > Générale > API).",
        "Docker : recréer le conteneur — docker compose up -d --force-recreate (un simple restart ne recharge pas env_file).",
        "Vérifier depuis le conteneur : docker compose exec glpia node dist/index.js --print-config → \"has_app_token\": true.",
        "Node.js natif : redémarrer le service après édition du .env (systemctl --user restart glpia.service).",
      ]
    : [
        "Renseigner GLPI_APP_TOKEN dans le .env du déploiement avec le « Client API » de l'instance GLPI (Configuration > Générale > API).",
        "Docker : recréer le conteneur — docker compose up -d --force-recreate (un simple docker compose restart ne recharge pas env_file).",
        "Vérifier depuis le conteneur : docker compose exec glpia node dist/index.js --print-config → \"has_app_token\": true.",
        "Node.js natif : renseigner le .env puis redémarrer le service (systemctl --user restart glpia.service).",
      ];

  return {
    error: invalid ? "GLPI_APP_TOKEN_INVALID" : "GLPI_APP_TOKEN_MISSING",
    status: err instanceof GlpiError ? (err.status ?? null) : null,
    message: invalid
      ? "App-Token GLPI refusé : GLPI rejette l'en-tête App-Token envoyé par GLPIA."
      : "App-Token GLPI absent : la requête envoyée par GLPIA ne contient aucun en-tête App-Token.",
    cause: invalid
      ? "GLPI_APP_TOKEN est défini mais ne correspond pas au Client API de cette instance GLPI."
      : "GLPI_APP_TOKEN est vide au démarrage du processus GLPIA (variable non chargée dans l'environnement, ou .env modifié sans redémarrage/recréation).",
    fix,
    glpi_error: glpiMessage,
    details: err instanceof GlpiError ? (err.detail ?? null) : null,
  };
}
