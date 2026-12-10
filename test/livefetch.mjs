// Vérification live : GLPIA pointe l'instance GLPI (.env) via @pablo/glpi-api
// et exécute une recherche + une lecture de timeline normalisée.
import { GlpiClient, GlpiService } from "@pablo/glpi-api";
import { loadConfig, toGlpiClientConfig, toGlpiServiceOptions } from "../dist/config.js";

const cfg = loadConfig();
const client = new GlpiClient(toGlpiClientConfig(cfg));
const svc = new GlpiService(client, toGlpiServiceOptions(cfg));

console.log("configured:", client.configured, "| prefix:", cfg.glpi.apiPrefix);

const tickets = await svc.searchTickets({ limit: 5 });
console.log("tickets récupérés:", tickets.length);
tickets.slice(0, 5).forEach((t) => {
  console.log(`- #${t.id} | statut=${t.status.label} | titre=${t.title || "(vide)"}`);
});

if (tickets.length) {
  const id = tickets[0].id;
  const tl = await svc.getTimeline(id);
  console.log(`timeline #${id}: ${tl.length} éléments (suivis/tâches/solutions/docs/validations)`);
}
await client.killSession().catch(() => {});
console.log("LIVE OK");
