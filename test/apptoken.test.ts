import test from "node:test";
import assert from "node:assert/strict";
import { GlpiError } from "@pablo/glpi-api";
import { diagnoseAppToken } from "../src/mcp/errors.js";

test("diagnoseAppToken : App-Token manquant → diagnostic actionnable", () => {
  const err = new GlpiError(
    "GLPI_VALIDATION",
    "Requête rejetée par GLPI (HTTP 400) : ERROR_APP_TOKEN_PARAMETERS_MISSING — le paramètre app_token est manquant",
    400,
    ["ERROR_APP_TOKEN_PARAMETERS_MISSING", "le paramètre app_token est manquant"],
  );
  const diag = diagnoseAppToken(err)!;
  assert.ok(diag, "un diagnostic doit être produit");
  assert.equal(diag.error, "GLPI_APP_TOKEN_MISSING");
  assert.equal(diag.status, 400);
  assert.match(diag.message, /App-Token GLPI absent/);
  assert.match(diag.cause, /GLPI_APP_TOKEN est vide/);
  assert.ok(diag.fix.some((f) => f.includes("docker compose up -d --force-recreate")));
  assert.ok(diag.fix.some((f) => f.includes("--print-config")));
  assert.match(diag.glpi_error, /app_token est manquant/);
});

test("diagnoseAppToken : App-Token invalide → message distinct", () => {
  const err = new GlpiError(
    "GLPI_VALIDATION",
    "Requête rejetée par GLPI (HTTP 400) : ERROR_APP_TOKEN_PARAMETERS_INVALID",
    400,
    ["ERROR_APP_TOKEN_PARAMETERS_INVALID", "l'app_token est invalide"],
  );
  const diag = diagnoseAppToken(err)!;
  assert.ok(diag);
  assert.equal(diag.error, "GLPI_APP_TOKEN_INVALID");
  assert.match(diag.message, /refusé/);
  assert.ok(diag.fix.some((f) => f.includes("Client API")));
});

test("diagnoseAppToken : une autre erreur GLPI n'est pas transformée", () => {
  const err = new GlpiError("GLPI_NOT_FOUND", "Ressource introuvable dans GLPI", 404, ["ERROR_ITEM_NOT_FOUND"]);
  assert.equal(diagnoseAppToken(err), null);
  assert.equal(diagnoseAppToken(new Error("boom")), null);
});
