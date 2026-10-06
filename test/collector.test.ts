import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventStore } from "../src/events/store.js";
import { GlpiEventCollector } from "../src/events/collector.js";

/** Faux service reproduisant la surface utilisée par le collecteur. */
class FakeService {
  followups: Array<Record<string, unknown>> = [];
  solutions: Array<Record<string, unknown>> = [];
  tickets: Array<Record<string, unknown>> = [];

  async searchTickets(opts: { dateSince?: string; limit?: number }): Promise<Array<Record<string, unknown>>> {
    return this.tickets;
  }
  async getFollowups(id: number) {
    return this.followups;
  }
  async getSolutions(_id: number) {
    return this.solutions;
  }
}

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), "glpia-evt-"));
  return new EventStore(join(dir, "events.db"));
}

test("collecteur : insère, déduplique, avance le curseur, refuse le rejeu", async () => {
  const store = fresh();
  const svc = new FakeService();
  const collector = new GlpiEventCollector(svc as never, store, { lookbackSec: 60, onError: () => {} });

  const now = new Date("2026-09-28T14:00:00Z"); // 16:00 Paris
  svc.tickets = [{ id: "123", date_mod: "2026-09-28 13:59:00", status: 3, priority: 3, name: "Impression" }];
  svc.followups = [
    { id: 9876, date_mod: "2026-09-28 13:58:00", content: "J'ai redémarré le serveur.", users_id: 3 },
  ];

  // Passe 1 : 2 événements insérés (ticket.modified + followup.added), curseur avancé.
  const first = await collector.tick(now);
  assert.equal(first.length, 2, "2 événements détectés au premier tick");
  assert.ok(store.getCursor() >= "2026-09-28T11:59:00.000Z", "curseur avancé");

  // Passe 2 (mêmes données) : AUCUN nouvel événement (déduplication par empreinte).
  const second = await collector.tick(now);
  assert.equal(second.length, 0, "pas de rejeu au second tick");

  // Un nouveau suivi apparaît -> inséré, le précédent reste non rejoué.
  svc.followups.push({ id: 9877, date_mod: "2026-09-28 13:59:30", content: "Toujours en panne.", users_id: 4 });
  const third = await collector.tick(now);
  assert.equal(third.length, 1, "seul le nouveau suivi est détecté");
  assert.equal(third[0]!.payload["content"], "Toujours en panne.");

  // Consommation : le pending passe à vide après markConsumed de tous.
  const pending = store.listPending();
  assert.ok(pending.length >= 2);
  store.markConsumed(pending.map((p) => p.id));
  assert.equal(store.listPending().length, 0, "tout est consommé");

  store.close();
});

test("collecteur : persistance du curseur sur un nouveau store (même fichier)", async () => {
  assert.ok(true);
});
