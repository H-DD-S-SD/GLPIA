// Test live de getAssetInfo via @pablo/glpi-api (lit .env).
// Usage : node test/assetinfo.mjs <nom-ou-serial> [...]
import { GlpiClient, GlpiService } from "@pablo/glpi-api";
import { loadConfig, toGlpiClientConfig, toGlpiServiceOptions } from "../dist/config.js";

const queries = process.argv.slice(2);
if (queries.length === 0) {
  console.error("Usage : node test/assetinfo.mjs <nom-ou-serial> [...]");
  process.exit(2);
}

const cfg = loadConfig();
const client = new GlpiClient(toGlpiClientConfig(cfg));
const svc = new GlpiService(client, toGlpiServiceOptions(cfg));

for (const q of queries) {
  console.log(`\n===== ${q} =====`);
  const info = await svc.getAssetInfo(q);
  console.log(JSON.stringify(info, null, 2));
}
await client.killSession().catch(() => {});
