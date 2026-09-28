// Vérification live : GLPIA pointe le vrai GLPI (lit .env) et exécute
// une recherche + une lecture de ticket via la couche service.
import { loadConfig } from "../dist/config.js";
import { GlpiClient } from "../dist/glpi/client.js";
import { GlpiService } from "../dist/service/service.js";

const cfg = loadConfig();
const client = new GlpiClient(cfg);
const svc = new GlpiService(client, cfg);

console.log("configured:", client.configured, "| prefix:", cfg.glpi.apiPrefix);

// Recherche des 5 tickets les plus récents.
const tickets = await svc.searchTickets({ limit: 5 });
console.log("tickets récupérés:", tickets.length);
tickets.slice(0, 5).forEach((t) => {
  console.log(`- #${t["id"]} | statut=${t["status"]} | nom=${t["name"] ?? "(vide)"}`);
});

// Si un ticket existe, récupère sa timeline pour valider les sous-endpoints.
if (tickets.length) {
  const id = Number(tickets[0]["id"]);
  const tl = await svc.getTimeline(id);
  console.log(`timeline #${id}: ${tl.length} éléments (suivis/tâches/solutions/docs)`);
}
await client.killSession().catch(() => {});
console.log("LIVE OK");
