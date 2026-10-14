// Sonde : ce que glpi_get_user renvoie réellement, et l'état LDAP de l'instance de test.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
const ACCESS_FILE = "C:/Users/robin.savouret/AppData/Local/hermes/glpi-test-acces.txt";
const raw = readFileSync(ACCESS_FILE, "utf8");
const base = (raw.match(/http:\/\/10\.0\.255\.\d+/) ?? [""])[0];
const AT = raw.match(/App-Token\s*[:=]\s*\**([A-Za-z0-9+/=_.-]{4,})/)[1];
const env = { ...process.env, GLPI_URL: base, GLPI_VERSION: "10", GLPI_APP_TOKEN: AT, GLPI_USER_TOKEN: "", GLPI_USERNAME: "glpi", GLPI_PASSWORD: "glpi", GLPI_EVENT_POLL_INTERVAL: "0", LOG_LEVEL: "error" };
const child = spawn(process.execPath, ["dist/index.js"], { env, stdio: ["pipe", "pipe", "pipe"] });
const pending = new Map(); let seq = 0, buf = "";
child.stdout.on("data", (d) => { buf += d; let nl; while ((nl = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1); if (!line) continue; let m; try { m = JSON.parse(line); } catch { continue; } if (m.id !== undefined && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); p(m.result); } } });
const send = (method, params = {}) => new Promise((res) => { const id = ++seq; pending.set(id, res); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
const call = async (name, args = {}) => { const r = await send("tools/call", { name, arguments: args }); const t = r.content?.find((c) => c.type === "text")?.text ?? ""; try { return JSON.parse(t); } catch { return { _raw: t.slice(0, 200) }; } };

await send("initialize", { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "probe", version: "1" } });
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

// 1) annuaires LDAP configures dans GLPI (API directe, hors MCP)
const s = await fetch(`${base}/apirest.php/initSession`, { method: "POST", headers: { "App-Token": AT, "Content-Type": "application/json" }, body: JSON.stringify({ login: "glpi", password: "glpi" }) }).then(r => r.json());
const H = { "App-Token": AT, "Session-Token": s.session_token, "Content-Type": "application/json" };
const ldap = await fetch(`${base}/apirest.php/AuthLDAP`, { headers: H }).then(r => r.json()).catch(e => ({ err: String(e) }));
console.log("\n=== AuthLDAP configures dans GLPI (test) ===");
console.log(JSON.stringify(ldap, null, 1).slice(0, 900));

// 2) utilisateurs de l'instance + leurs champs LDAP via glpi_get_user
const users = await call("glpi_search_users", { limit: 20 });
console.log("\n=== utilisateurs trouves ===");
const arr = Array.isArray(users) ? users : users.data ?? [];
const ids = arr.map(u => u.id ?? u[0]).filter(x => x !== undefined).slice(0, 12);
console.log(JSON.stringify(arr.slice(0, 12)).slice(0, 700));

for (const id of ids.slice(0, 6)) {
  const u = await call("glpi_get_user", { id });
  if (u && !u._raw) {
    console.log(`\n--- get_user id=${id} ---`);
    console.log(`  login=${u.name}  auths_id=${u.auths_id ?? "-"}  auths_id_name=${u.auths_id_name ?? "-"}`);
    console.log(`  user_dn=${u.user_dn ?? "-"}  sync=${u.sync_field ?? u.sync_field_name ?? "-"}  last_sync=${u.last_sync ?? "-"}`);
    console.log(`  cles renvoyees : ${Object.keys(u).join(", ")}`);
  }
}
child.kill();
process.exit(0);
