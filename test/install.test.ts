import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

test("install.sh : masque les jetons par des astérisques, gère backspace/flèches/bracketed-paste sans polluer .env", () => {
  const workDir = mkdtempSync(join(tmpdir(), "glpia-install-pty-"));
  try {
    cpSync(join(repoRoot, "install.sh"), join(workDir, "install.sh"));

    const pyScript = String.raw`
import os, pty, select, subprocess, sys, time

work_dir = sys.argv[1]
master, slave = pty.openpty()
proc = subprocess.Popen(
    ["bash", os.path.join(work_dir, "install.sh"), "--skip-install", "--skip-check"],
    stdin=slave,
    stdout=slave,
    stderr=slave,
    cwd=work_dir,
    close_fds=True,
)
os.close(slave)

buf = b""
def read_until(needle, timeout=5.0):
    global buf
    deadline = time.time() + timeout
    while time.time() < deadline:
        if needle in buf:
            return
        r, _, _ = select.select([master], [], [], 0.05)
        if r:
            try:
                chunk = os.read(master, 4096)
                if not chunk:
                    break
                buf += chunk
            except OSError:
                break
    raise AssertionError(f"Timeout waiting for {needle!r}; got: {buf.decode('utf-8', 'replace')[-400:]}")

steps = [
    (b"URL de l'instance GLPI", b"https://glpi.exemple.fr\n"),
    (b"Version GLPI", b"11\n"),
    # App-Token: tape 'abc' + Backspace + 'def' + fleche gauche + bracketed paste '99' + Entree
    (b"GLPI App-Token", b"abc\x7fdef\x1b[D\x1b[200~99\x1b[201~\n"),
    (b"certificat TLS", b"false\n"),
    (b"Mode lecture seule", b"true\n"),
    (b"Masquer les outils", b"false\n"),
    (b"Transport MCP", b"httpStream\n"),
    (b"Adresse d'", b"127.0.0.1\n"),
    (b"Port HTTP", b"8443\n"),
    (b"Chemin endpoint HTTP", b"/mcp\n"),
    # MCP_AUTH_TOKEN: tape 'wrong' + Ctrl-U + 'ok42' + Entree
    (b"MCP_AUTH_TOKEN", b"wrong\x15ok42\n"),
    (b"Expiration d'inactivit", b"1800\n"),
]

for prompt, answer in steps:
    read_until(prompt)
    time.sleep(0.05)
    os.write(master, answer)

deadline = time.time() + 5.0
while proc.poll() is None and time.time() < deadline:
    r, _, _ = select.select([master], [], [], 0.05)
    if r:
        try:
            chunk = os.read(master, 4096)
            if chunk:
                buf += chunk
        except OSError:
            break
proc.wait(timeout=5)
os.close(master)
assert proc.returncode == 0, f"install.sh exited {proc.returncode}: {buf.decode('utf-8', 'replace')}"
sys.stdout.write(buf.decode("utf-8", "replace"))
`;

    const ttyOut = execFileSync("python3", ["-c", pyScript, workDir], { encoding: "utf8" });

    // Les jetons en clair ne doivent jamais apparaître à l'écran
    assert.ok(!ttyOut.includes("abdef99"), "Le App-Token ne doit pas s'afficher en clair sur le TTY");
    assert.ok(!ttyOut.includes("ok42"), "Le MCP_AUTH_TOKEN ne doit pas s'afficher en clair sur le TTY");

    // Des astérisques doivent être affichés pour la saisie masquée
    assert.ok(ttyOut.includes("***\b \b*****"), `Astérisques attendus sur le TTY pour App-Token, reçu: ${JSON.stringify(ttyOut)}`);
    assert.ok(ttyOut.includes("****"), "Astérisques attendus sur le TTY pour MCP_AUTH_TOKEN");

    // Vérifier les valeurs exactes écrites dans .env (zéro séquence ESC)
    const envContent = readFileSync(join(workDir, ".env"), "utf8");
    assert.ok(!envContent.includes("\x1b"), ".env ne doit contenir aucune séquence ANSI ESC");
    assert.match(envContent, /^GLPI_APP_TOKEN=abdef99$/m);
    assert.match(envContent, /^MCP_AUTH_TOKEN=ok42$/m);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
