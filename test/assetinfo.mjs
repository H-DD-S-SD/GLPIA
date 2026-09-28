// Test live de glpi_get_asset_info : cherche le poste par serial et vérifie
// les consommables (attribution native + mention en commentaire).
import { loadConfig } from "../dist/config.js";
import { GlpiClient } from "../dist/glpi/client.js";
import { GlpiService } from "../dist/service/service.js";

const cfg = loadConfig();
const svc = new GlpiService(new GlpiClient(cfg), cfg);

for (const q of ["5XWV4C4", "HLDCHA-INFSR"]) {
  console.log(`\n===== ${q} =====`);
  const info = await svc.getAssetInfo(q);
  console.log(JSON.stringify(info, null, 2));
}
await svc.client.killSession().catch(() => {});
