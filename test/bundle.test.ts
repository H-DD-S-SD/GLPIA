import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

test("build-bundle : génère une archive autonome avec Docker + vendor @pablo/* et zéro référence Forgejo", () => {
  const workDir = mkdtempSync(join(tmpdir(), "glpia-bundle-test-"));
  const outDir = join(workDir, "out");
  const extractDir = join(workDir, "extract");

  try {
    const stdout = execFileSync(
      process.execPath,
      [join(repoRoot, "scripts", "build-bundle.mjs"), "--out", outDir],
      { cwd: repoRoot, encoding: "utf8" },
    );
    const meta = JSON.parse(stdout);
    assert.ok(existsSync(meta.archive), "archive .tar.gz manquante");
    assert.ok(existsSync(meta.sha256_file), "fichier .sha256 manquant");

    const actualSha = createHash("sha256").update(readFileSync(meta.archive)).digest("hex");
    const shaContent = readFileSync(meta.sha256_file, "utf8").trim();
    assert.equal(meta.sha256, actualSha);
    assert.ok(shaContent.startsWith(`${actualSha}  `));

    mkdirSync(extractDir, { recursive: true });
    execFileSync("tar", ["-xzf", meta.archive, "-C", extractDir]);
    const topDirs = readdirSync(extractDir);
    assert.equal(topDirs.length, 1);
    const bundleRoot = join(extractDir, topDirs[0]!);

    for (const rel of [
      "Dockerfile",
      "compose.yaml",
      ".dockerignore",
      "install.sh",
      ".env.example",
      "README.md",
      "package.json",
      "package-lock.json",
      ".npmrc",
      "dist/index.js",
    ]) {
      assert.ok(existsSync(join(bundleRoot, rel)), `Fichier manquant dans le bundle : ${rel}`);
    }

    const vendorFiles = readdirSync(join(bundleRoot, "vendor"));
    assert.ok(
      vendorFiles.some((f) => /^pablo-glpi-api-.*\.tgz$/.test(f)),
      "@pablo/glpi-api .tgz absent de vendor/",
    );
    assert.ok(
      vendorFiles.some((f) => /^pablo-forgejo-updater-.*\.tgz$/.test(f)),
      "@pablo/forgejo-updater .tgz absent de vendor/",
    );

    for (const manifest of ["package.json", "package-lock.json", ".npmrc"]) {
      const content = readFileSync(join(bundleRoot, manifest), "utf8");
      assert.ok(
        !content.includes("forgejo.home.lab"),
        `${manifest} ne doit contenir aucune référence à forgejo.home.lab`,
      );
    }

    const bundlePkg = JSON.parse(readFileSync(join(bundleRoot, "package.json"), "utf8"));
    assert.match(bundlePkg.dependencies["@pablo/glpi-api"], /^file:\.\/vendor\/pablo-glpi-api-.*\.tgz$/);
    assert.match(
      bundlePkg.dependencies["@pablo/forgejo-updater"],
      /^file:\.\/vendor\/pablo-forgejo-updater-.*\.tgz$/,
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
