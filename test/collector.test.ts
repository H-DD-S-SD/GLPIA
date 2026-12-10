import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NormalizedFollowup, NormalizedSolution, NormalizedTicketSummary } from "@pablo/glpi-api";
import { EventStore } from "../src/events/store.js";
import { GlpiEventCollector } from "../src/events/collector.js";

class FakeService {
  followups: NormalizedFollowup[] = [];
  solutions: NormalizedSolution[] = [];
  tickets: NormalizedTicketSummary[] = [];

  async searchTickets(): Promise<NormalizedTicketSummary[]> {
    return this.tickets;
  }
  async getFollowups(): Promise<NormalizedFollowup[]> {
    return this.followups;
  }
  async getSolutions(): Promise<NormalizedSolution[]> {
    return this.solutions;
  }
}

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), "glpia-evt-"));
  return new EventStore(join(dir, "events.db"));
}

test("collecteur : insère événements normalisés, déduplique, avance le curseur, refuse le rejeu", async () => {
  const store = fresh();
  const svc = new FakeService();
  const collector = new GlpiEventCollector(svc as never, store, { lookbackSec: 60, onError: () => {} });

  const now = new Date("2026-09-28T14:00:00Z");
  svc.tickets = [
    {
      id: 123,
      title: "Impression",
      status: { id: 3, label: "En cours" },
      type: { id: 1, label: "Incident" },
      priority: { id: 3, label: "Normale" },
      urgency: { id: 3, label: "Moyenne" },
      impact: { id: 3, label: "Moyen" },
      category: { id: 7, name: "Imprimantes" },
      entity: { id: 0, name: "Entité racine" },
      requesters: [],
      assignees: [],
      assigned_groups: [],
      opened_at: "2026-09-28 13:00:00",
      updated_at: "2026-09-28 13:59:00",
    },
  ];
  svc.followups = [
    {
      id: 9876,
      ticket_id: 123,
      date: "2026-09-28 13:58:00",
      updated_at: "2026-09-28 13:58:00",
      author: null,
      editor: null,
      is_private: false,
      visibility: "public",
      heading: "Suivi",
      request_source: null,
      content: "J'ai redémarré le serveur.",
    },
  ];

  // Passe 1 : 2 événements insérés (ticket.modified + followup.added), curseur avancé.
  const first = await collector.tick(now);
  assert.equal(first.length, 2, "2 événements détectés au premier tick");
  assert.deepEqual(first[0]!.payload["status"], { id: 3, label: "En cours" });
  assert.deepEqual(first[0]!.payload["category"], { id: 7, name: "Imprimantes" });
  assert.ok(store.getCursor() >= "2026-09-28T11:59:00.000Z", "curseur avancé");

  // Passe 2 (mêmes données) : AUCUN nouvel événement (déduplication par empreinte).
  const second = await collector.tick(now);
  assert.equal(second.length, 0, "pas de rejeu au second tick");

  // Un nouveau suivi apparaît -> inséré, le précédent reste non rejoué.
  svc.followups.push({
    id: 9877,
    ticket_id: 123,
    date: "2026-09-28 13:59:30",
    updated_at: "2026-09-28 13:59:30",
    author: null,
    editor: null,
    is_private: true,
    visibility: "private",
    heading: "Note privée",
    request_source: null,
    content: "Toujours en panne.",
  });
  const third = await collector.tick(now);
  assert.equal(third.length, 1, "seul le nouveau suivi est détecté");
  assert.equal(third[0]!.payload["content"], "Toujours en panne.");
  assert.equal(third[0]!.payload["visibility"], "private");

  // Consommation : le pending passe à vide après markConsumed de tous.
  const pending = store.listPending();
  assert.ok(pending.length >= 2);
  store.markConsumed(pending.map((p) => p.id));
  assert.equal(store.listPending().length, 0, "tout est consommé");

  store.close();
});
