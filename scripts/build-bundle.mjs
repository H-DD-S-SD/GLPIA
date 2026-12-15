#!/usr/bin/env node
/**
 * Construit une archive autonome `glpia-v<version>-standalone.tar.gz` (et son `.sha256`)
 * embarquant les paquets internes `@pablo/*` (`@pablo/glpi-api`, `@pablo/forgejo-updater`)
 * dans `./vendor/*.tgz`, afin de pouvoir déployer GLPIA (Docker ou Node.js natif)
 * sur un serveur sans accès au VPN homelab ni à `forgejo.home.lab`.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

function parseArgs(argv) {
  let outDir = join(repoRoot, "release");
  let archiveName = null;
  let skipBuild = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out" && argv[i + 1]) {
      outDir = resolve(argv[++i]);
    } else if (a === "--name" && argv[i + 1]) {
      archiveName = argv[++i];
    } else if (a === "--skip-build") {
      skipBuild = true;
    } else if (a === "-h" || a === "--help") {
      console.log(
        "Usage: node scripts/build-bundle.mjs [--out <dir>] [--name <archive.tar.gz>] [--skip-build]",
      );
      process.exit(0);
    } else {
      throw new Error(`Option inconnue : ${a}`);
    }
  }
  return { outDir, archiveName, skipBuild };
}

function sha256File(filePath) {
  const hash = createHash("sha256");
  hash.update(readFileSync(filePath));
  return hash.digest("hex");
}

function main() {
  const { outDir, archiveName, skipBuild } = parseArgs(process.argv.slice(2));
  const pkgPath = join(repoRoot, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const version = String(pkg.version || "0.0.0");
  const finalName = archiveName || `glpia-v${version}-standalone.tar.gz`;

  if (!skipBuild && !existsSync(join(repoRoot, "dist", "index.js"))) {
    execFileSync("npm", ["run", "build"], { cwd: repoRoot, stdio: "inherit" });
  }
  if (!existsSync(join(repoRoot, "dist", "index.js"))) {
    throw new Error("dist/index.js introuvable : lancez `npm run build` avant `npm run bundle`.");
  }

  const internalDeps = Object.keys(pkg.dependencies || {}).filter((name) => name.startsWith("@pablo/"));
  if (internalDeps.length === 0) {
    throw new Error("Aucune dépendance @pablo/* trouvée dans package.json.");
  }

  const tmpRoot = mkdtempSync(join(tmpdir(), "glpia-bundle-"));
  const stageName = `glpia-${version}`;
  const stageDir = join(tmpRoot, stageName);
  const vendorDir = join(stageDir, "vendor");

  try {
    mkdirSync(vendorDir, { recursive: true });

    // 1. Pack de chaque paquet interne @pablo/* depuis node_modules (sans lancer prepack)
    const vendored = {};
    for (const depName of internalDeps) {
      const modDir = join(repoRoot, "node_modules", ...depName.split("/"));
      if (!existsSync(join(modDir, "package.json"))) {
        throw new Error(
          `Dépendance ${depName} introuvable dans node_modules : lancez npm ci avant npm run bundle.`,
        );
      }
      const before = new Set(readdirSync(vendorDir));
      // npm pack exécute le script `prepare` de la dépendance installée (même avec
      // --ignore-scripts), or sa devDependency `typescript` a disparu de node_modules :
      // on packe une copie temporaire dont les scripts sont retirés.
      const packSrc = mkdtempSync(join(tmpdir(), "glpia-pack-"));
      try {
        cpSync(modDir, packSrc, { recursive: true });
        const packPkgPath = join(packSrc, "package.json");
        const packPkg = JSON.parse(readFileSync(packPkgPath, "utf8"));
        delete packPkg.scripts;
        writeFileSync(packPkgPath, JSON.stringify(packPkg, null, 2));
        execFileSync(
          "npm",
          ["pack", "--ignore-scripts", "--pack-destination", vendorDir],
          { cwd: packSrc, stdio: ["ignore", "pipe", "inherit"] },
        );
      } finally {
        rmSync(packSrc, { recursive: true, force: true });
      }
      const after = readdirSync(vendorDir).filter((f) => !before.has(f) && f.endsWith(".tgz"));
      if (after.length !== 1) {
        throw new Error(`Impossible d'identifier le .tgz généré pour ${depName} (${after.join(", ")})`);
      }
      vendored[depName] = after[0];
    }

    // 2. Copie des fichiers projet (Docker, install.sh, sources et build dist/)
    const filesToCopy = [
      "Dockerfile",
      "compose.yaml",
      ".dockerignore",
      ".env.example",
      "install.sh",
      "README.md",
      "tsconfig.json",
      "CHANGELOG.md",
      "LICENSE",
    ];
    for (const rel of filesToCopy) {
      const src = join(repoRoot, rel);
      if (existsSync(src)) {
        cpSync(src, join(stageDir, rel));
      }
    }
    chmodSync(join(stageDir, "install.sh"), 0o755);

    for (const dir of ["src", "dist"]) {
      cpSync(join(repoRoot, dir), join(stageDir, dir), { recursive: true });
    }

    // 3. .npmrc neutre (aucune référence à forgejo.home.lab)
    writeFileSync(
      join(stageDir, ".npmrc"),
      [
        "# Archive autonome GLPIA : @pablo/glpi-api et @pablo/forgejo-updater sont embarqués dans ./vendor/",
        "# Aucun accès au registre privé ni au VPN homelab requis.",
        "",
      ].join("\n"),
      "utf8",
    );

    // 4. package.json réécrit vers file:./vendor/*.tgz
    const bundlePkg = structuredClone(pkg);
    for (const [depName, tgz] of Object.entries(vendored)) {
      bundlePkg.dependencies[depName] = `file:./vendor/${tgz}`;
    }
    if (bundlePkg.scripts && "bundle" in bundlePkg.scripts) {
      delete bundlePkg.scripts.bundle;
    }
    writeFileSync(join(stageDir, "package.json"), `${JSON.stringify(bundlePkg, null, 2)}\n`, "utf8");

    // 5. Génération de package-lock.json autonome (sans NODE_EXTRA_CA_CERTS ni registre Forgejo)
    const cleanEnv = { ...process.env };
    delete cleanEnv.NODE_EXTRA_CA_CERTS;
    delete cleanEnv.npm_config_registry;
    execFileSync(
      "npm",
      ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"],
      { cwd: stageDir, env: cleanEnv, stdio: ["ignore", "pipe", "inherit"] },
    );

    // 6. Contrôle strict : zéro référence à forgejo.home.lab dans les manifests de dépendances
    for (const checkFile of ["package.json", "package-lock.json", ".npmrc"]) {
      const content = readFileSync(join(stageDir, checkFile), "utf8");
      if (content.includes("forgejo.home.lab")) {
        throw new Error(
          `Référence interdite à forgejo.home.lab détectée dans ${checkFile} du bundle autonome.`,
        );
      }
    }

    // 7. Création de l'archive tar.gz + empreinte sha256
    mkdirSync(outDir, { recursive: true });
    const outPath = join(outDir, finalName);
    execFileSync("tar", ["-czf", outPath, "-C", tmpRoot, stageName], { stdio: "inherit" });

    const sha = sha256File(outPath);
    const shaPath = `${outPath}.sha256`;
    writeFileSync(shaPath, `${sha}  ${finalName}\n`, "utf8");

    const sizeKb = (statSync(outPath).size / 1024).toFixed(1);
    console.log(
      JSON.stringify(
        {
          archive: outPath,
          sha256_file: shaPath,
          sha256: sha,
          size_kb: Number(sizeKb),
          vendored,
        },
        null,
        2,
      ),
    );
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main();
