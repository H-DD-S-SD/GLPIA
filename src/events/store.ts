import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface GlpiEvent {
  /** Type d'événement : followup.added, ticket.updated, ... */
  type: string;
  ticket_id: number;
  itemtype: string;
  items_id: number;
  /** Identifiant métier stable de la ligne modifiée (id de suivi, de log...). */
  recordKey: string;
  occurred_at: string; // ISO 8601 (date_mod)
  agent?: string; // file d'agent cible (optionnel)
  payload: Record<string, unknown>;
}

export interface StoredEvent extends GlpiEvent {
  id: number;
  fingerprint: string;
  consumed: 0 | 1;
  delivered_at: string | null;
}

/**
 * Store persistant des événements GLPI (SQLite, module natif node:sqlite).
 *
 * Deux responsabilités :
 *  - DÉDUPLICATION : chaque événement reçoit une empreinte sha256 (itemtype,
 *    items_id, recordKey, occurred_at). `INSERT OR IGNORE` garantit qu'un même
 *    événement n'est jamais inséré deux fois, même après redémarrage.
 *  - PERSISTANCE : le store survit au redémarrage du serveur ; les événements
 *    non consommés ne sont jamais perdus et jamais rejoués une fois consommés.
 */
export class EventStore {
  private db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:" && !dbPath.startsWith("file::memory:")) {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ingest_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        fingerprint TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL,
        ticket_id INTEGER NOT NULL,
        itemtype TEXT NOT NULL,
        items_id INTEGER NOT NULL,
        record_key TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        agent TEXT NOT NULL DEFAULT '',
        payload TEXT NOT NULL,
        consumed INTEGER NOT NULL DEFAULT 0,
        delivered_at TEXT,
        inserted_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ingest_pending ON ingest_events(consumed, agent, occurred_at);
      CREATE TABLE IF NOT EXISTS event_cursor (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_seen TEXT NOT NULL
      );
    `);
  }

  static fingerprint(ev: Omit<GlpiEvent, "agent">): string {
    return createHash("sha256")
      .update(`${ev.itemtype}|${ev.items_id}|${ev.recordKey}|${ev.occurred_at}|${ev.type}`)
      .digest("hex");
  }

  /**
   * Insère les événements non encore vus. Retourne ceux réellement nouveaux.
   * Les doublons (même empreinte déjà présente) sont ignorés silencieusement.
   */
  insertIfNew(events: GlpiEvent[]): StoredEvent[] {
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO ingest_events
        (fingerprint, type, ticket_id, itemtype, items_id, record_key, occurred_at, agent, payload, inserted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const inserted: StoredEvent[] = [];
    const now = new Date().toISOString();
    for (const ev of events) {
      const fp = EventStore.fingerprint(ev);
      const res = insert.run(
        fp,
        ev.type,
        ev.ticket_id,
        ev.itemtype,
        ev.items_id,
        ev.recordKey,
        ev.occurred_at,
        ev.agent ?? "",
        JSON.stringify(ev.payload),
        now,
      );
      if (res.changes > 0) {
        inserted.push({ ...ev, id: Number(res.lastInsertRowid), fingerprint: fp, consumed: 0, delivered_at: null });
      }
    }
    return inserted;
  }

  /** Événements non consommés, éventuellement par file d'agent. */
  listPending(agent?: string, limit = 50): StoredEvent[] {
    const rows = agent
      ? this.db.prepare(
          `SELECT * FROM ingest_events WHERE consumed = 0 AND agent = ? ORDER BY occurred_at ASC LIMIT ?`,
        ).all(agent, limit)
      : this.db.prepare(`SELECT * FROM ingest_events WHERE consumed = 0 ORDER BY occurred_at ASC LIMIT ?`).all(limit);
    return (rows as Array<Record<string, unknown>>).map((r) => this.rowToEvent(r));
  }

  /** Marque des événements comme consommés (jamais réinjectés ensuite). */
  markConsumed(ids: number[]): number {
    if (ids.length === 0) return 0;
    const stmt = this.db.prepare(
      `UPDATE ingest_events SET consumed = 1, delivered_at = ? WHERE id = ? AND consumed = 0`,
    );
    let n = 0;
    const now = new Date().toISOString();
    for (const id of ids) n += Number(stmt.run(now, id).changes);
    return n;
  }

  getCursor(): string {
    const row = this.db.prepare(`SELECT last_seen FROM event_cursor WHERE id = 1`).get() as
      | { last_seen: string }
      | undefined;
    return row?.last_seen ?? "";
  }

  setCursor(iso: string): void {
    this.db
      .prepare(
        `INSERT INTO event_cursor (id, last_seen) VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen`,
      )
      .run(iso);
  }

  /** Efface les événements consommés de plus de `days` jours (ménage). */
  prune(days = 7): number {
    const cutoff = new Date(Date.now() - days * 86400_000).toISOString();
    return Number(this.db.prepare(`DELETE FROM ingest_events WHERE consumed = 1 AND delivered_at < ?`).run(cutoff).changes);
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* ignore */
    }
  }

  private rowToEvent(r: Record<string, unknown>): StoredEvent {
    return {
      id: Number(r.id),
      fingerprint: String(r.fingerprint),
      type: String(r.type),
      ticket_id: Number(r.ticket_id),
      itemtype: String(r.itemtype),
      items_id: Number(r.items_id),
      recordKey: String(r.record_key),
      occurred_at: String(r.occurred_at),
      agent: String(r.agent),
      payload: JSON.parse(String(r.payload)) as Record<string, unknown>,
      consumed: Number(r.consumed) as 0 | 1,
      delivered_at: r.delivered_at ? String(r.delivered_at) : null,
    };
  }
}
