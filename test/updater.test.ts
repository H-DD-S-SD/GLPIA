import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseUpdateArgs, resolveTarget, runUpdate, type FetchLike } from "@pablo/forgejo-updater";

test("parseUpdateArgs : reconnait update et --update dans toutes les formes", () => {
  assert.equal(parseUpdateArgs(["node", "glpia", "--http"]), null);
  assert.deepEqual(parseUpdateArgs(["node", "glpia", "--update"]), {
    target: null,
    yes: false,
    checkOnly: false,
    force: false,
  });
  assert.deepEqual(parseUpdateArgs(["node", "glpia", "update", "0.1.1", "--yes"]), {
    target: "0.1.1",
    yes: true,
    checkOnly: false,
    force: false,
  });
  assert.deepEqual(parseUpdateArgs(["node", "glpia", "--update=/tmp/TAG", "--check"]), {
    target: "/tmp/TAG",
    yes: false,
    checkOnly: true,
    force: false,
  });
});

test("resolveTarget : lit un fichier TAG et rejette un chemin inexistant", () => {
  const dir = mkdtempSync(join(tmpdir(), "glpia-tag-test-"));
  try {
    const tagFile = join(dir, "TAG");
    writeFileSync(tagFile, "# pinned\nv0.1.1\n", "utf8");
    assert.deepEqual(resolveTarget(tagFile), { mode: "tag", value: "v0.1.1" });
    assert.deepEqual(resolveTarget(null), { mode: "latest", value: null });
    assert.throws(() => resolveTarget(join(dir, "missing.tag")), /introuvable/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runUpdate : affiche les notes, demande confirmation, telecharge et installe", async () => {
  const dir = mkdtempSync(join(tmpdir(), "glpia-archive-"));
  try {
    const srcDir = join(dir, "GLPIA");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, "package.json"), JSON.stringify({ name: "glpia", version: "0.1.1" }));
    writeFileSync(join(srcDir, "MARKER"), "ok");
    const tgzPath = join(dir, "glpia.tar.gz");
    execFileSync("tar", ["-czf", tgzPath, "-C", dir, "GLPIA"]);
    const tgzBytes = await import("node:fs/promises").then((fs) => fs.readFile(tgzPath));

    const fakeFetch: FetchLike = async (url) => {
      if (url.endsWith("/releases/latest") || url.endsWith("/releases/tags/v0.1.1")) {
        const body = JSON.stringify({
          tag_name: "v0.1.1",
          name: "v0.1.1",
          body: "- Support CLI --update",
          published_at: "2026-12-10T19:00:00Z",
          tarball_url: "https://forgejo.home.lab/pablo/GLPIA/archive/v0.1.1.tar.gz",
          assets: [],
        });
        return {
          status: 200,
          text: async () => body,
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      }
      if (url.endsWith("/v0.1.1.tar.gz")) {
        return {
          status: 200,
          text: async () => "",
          arrayBuffer: async () => tgzBytes.buffer.slice(tgzBytes.byteOffset, tgzBytes.byteOffset + tgzBytes.byteLength),
        };
      }
      return { status: 404, text: async () => "{}", arrayBuffer: async () => new ArrayBuffer(0) };
    };

    const lines: string[] = [];
    const installed: string[] = [];

    const rcCancel = await runUpdate({
      repo: "pablo/GLPIA",
      currentVersion: "0.1.0",
      target: null,
      fetchFn: fakeFetch,
      installFn: async (_d, r) => {
        installed.push(r.tag);
      },
      askFn: async () => "n",
      outFn: (l) => lines.push(l),
    });
    assert.equal(rcCancel, 0);
    assert.deepEqual(installed, []);
    assert.ok(lines.some((l) => l.includes("Support CLI --update")));

    const rcOk = await runUpdate({
      repo: "pablo/GLPIA",
      currentVersion: "0.1.0",
      target: "0.1.1",
      fetchFn: fakeFetch,
      installFn: async (d, r) => {
        installed.push(r.tag + ":" + (await import("node:fs/promises").then((fs) => fs.readFile(join(d, "MARKER"), "utf8"))));
      },
      askFn: async () => "o",
      outFn: (l) => lines.push(l),
    });
    assert.equal(rcOk, 0);
    assert.deepEqual(installed, ["v0.1.1:ok"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
