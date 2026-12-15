import { test } from "node:test";
import assert from "node:assert/strict";
import { EventStore } from "../src/events/store.js";
import { ApprovalStore } from "../src/mcp/approval.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function freshStore() {
  const dir = mkdtempSync(join(tmpdir(), "glpia-"));
  return new EventStore(join(dir, "events.db"));
}

test("EventStore : déduplication par empreinte", () => {
  const s = freshStore();
  const ev = {
    type: "followup.added",
    ticket_id: 123,
    itemtype: "ITILFollowup",
    items_id: 9876,
    recordKey: "followup:9876",
    occurred_at: "2026-09-28T10:00:00Z",
    payload: { content: "test" },
  };
  const first = s.insertIfNew([ev]);
  assert.equal(first.length, 1, "premier insert = 1 événement");
  const again = s.insertIfNew([ev]); // même empreinte
  assert.equal(again.length, 0, "doublon ignoré");
  // un événement différent du même ticket est inséré
  const other = s.insertIfNew([{ ...ev, items_id: 9999, recordKey: "followup:9999" }]);
  assert.equal(other.length, 1, "événement distinct inséré");
  s.close();
});

test("EventStore : pending + markConsumed persistant", () => {
  const s = freshStore();
  s.insertIfNew([
    { type: "ticket.modified", ticket_id: 1, itemtype: "Ticket", items_id: 1, recordKey: "ticket:1", occurred_at: "2026-09-28T09:00:00Z", payload: { status: 5 } },
    { type: "followup.added", ticket_id: 2, itemtype: "ITILFollowup", items_id: 5, recordKey: "followup:5", occurred_at: "2026-09-28T09:05:00Z", payload: {} },
  ]);
  const pending = s.listPending();
  assert.equal(pending.length, 2);
  s.markConsumed([pending[0]!.id]);
  const after = s.listPending();
  assert.equal(after.length, 1, "un événement consommé retiré du pending");
  assert.equal(after[0]!.ticket_id, 2);
  // re-consommer le même : aucun effet
  assert.equal(s.markConsumed([pending[0]!.id]), 0, "re-consommation = 0 ligne");
  s.close();
});

test("EventStore : curseur persistant", () => {
  const s = freshStore();
  s.setCursor("2026-09-28T08:00:00Z");
  assert.equal(s.getCursor(), "2026-09-28T08:00:00Z");
  s.setCursor("2026-09-28T09:00:00Z");
  assert.equal(s.getCursor(), "2026-09-28T09:00:00Z");
  s.close();
});

test("ApprovalStore : staging puis confirm exécute l'action", async () => {
  const a = new ApprovalStore(300);
  let executed = 0;
  const view = a.stage({
    kind: "ticket.update",
    summary: "Modifier le ticket #1",
    detail: "Statut : En cours → Résolu",
    execute: async () => {
      executed++;
      return { ok: true };
    },
  });
  assert.equal(a.size, 1);
  const { result } = await a.confirm(view.id);
  assert.equal(executed, 1, "l'action a bien été exécutée à la confirmation");
  assert.deepEqual(result, { ok: true });
  assert.equal(a.size, 0, "l'action est retirée après exécution");
});

test("ApprovalStore : confirm d'une action inconnue lève une erreur", async () => {
  const a = new ApprovalStore(300);
  await assert.rejects(() => a.confirm("n'existe pas"), /inconnue/);
});

test("ApprovalStore : expiration (TTL) refuse l'exécution", async () => {
  const a = new ApprovalStore(1); // TTL 1s
  const view = a.stage({ kind: "x", summary: "s", detail: "d", execute: async () => ({}) });
  await new Promise((r) => setTimeout(r, 1100));
  await assert.rejects(() => a.confirm(view.id), /expir/);
});

test("ApprovalStore : cancel supprime sans exécuter", async () => {
  const a = new ApprovalStore(300);
  let executed = 0;
  const view = a.stage({ kind: "x", summary: "s", detail: "d", execute: async () => { executed++; } });
  assert.equal(a.cancel(view.id), true);
  assert.equal(a.size, 0);
  assert.equal(executed, 0);
});

test("ApprovalStore : une action expirée reste reconnaissable (PENDING_EXPIRED) après purge", async () => {
  const a = new ApprovalStore(1);
  const staged = a.stage({
    kind: "ticket.update",
    summary: "test",
    detail: "test",
    execute: async () => ({ ok: true }),
  });
  await new Promise((r) => setTimeout(r, 1100));
  // list() purge les entrées expirées : l'id doit rester identifiable comme expiré.
  assert.equal(a.list().length, 0);
  await assert.rejects(() => a.confirm(staged.id), /expirée/i);
  const res = a.cancelWithReason(staged.id);
  assert.deepEqual(res, { cancelled: false, reason: "PENDING_EXPIRED" });
});
