import type { GlpiService } from "@pablo/glpi-api";
import type { EventStore, GlpiEvent, StoredEvent } from "./store.js";

export interface EventCollectorOptions {
  lookbackSec: number;
  pollLimit?: number;
  onError?: (err: unknown) => void;
  /** Appelé après chaque passe avec les événements réellement nouveaux. */
  onInsert?: (events: StoredEvent[]) => void;
}

/**
 * Normalise une date GLPI ("2026-09-28 17:03:55", heure locale serveur)
 * en ISO UTC pour comparer de façon fiable avec `new Date().toISOString()`.
 */
export function glpiDateToIso(glpi: string | null | undefined): string {
  if (!glpi) return "";
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(glpi);
  if (!m) return glpi;
  const d = new Date(`${m[1]}T${m[2]}`); // interprétation locale
  return Number.isNaN(d.getTime()) ? glpi : d.toISOString();
}

/**
 * Collecteur d'événements GLPI par POLLING.
 *
 * Interroge les tickets modifiés depuis le curseur (avec fenêtre de chevauchement),
 * puis produit des événements normalisés et lisibles par un LLM :
 *   - `ticket.modified`  : titre, statut, priorité, type, catégorie (libellés inclus)
 *   - `followup.added`   : nouveaux suivis (texte nettoyé, visibilité)
 *   - `solution.added`   : nouvelles solutions (texte nettoyé, statut d'approbation)
 */
export class GlpiEventCollector {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private service: GlpiService,
    private store: EventStore,
    private options: EventCollectorOptions,
  ) {}

  start(intervalSec: number): void {
    if (this.timer) return;
    void this.tick().catch((e) => this.options.onError?.(e));
    this.timer = setInterval(() => {
      void this.tick().catch((e) => this.options.onError?.(e));
    }, intervalSec * 1000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Une passe de collecte. `now` est injectable pour les tests déterministes. */
  async tick(now: Date = new Date()): Promise<StoredEvent[]> {
    const baseCursor = this.store.getCursor();
    const lookbackIso = new Date(now.getTime() - this.options.lookbackSec * 1000).toISOString();
    const cursor = baseCursor && baseCursor < lookbackIso ? baseCursor : lookbackIso;

    // `enrich: false` évite N appels NameResolver par passe ; les enums (statut, priorité, type)
    // et libellés déjà retournés par GLPI (catégorie, entité) sont tout de même normalisés !
    const tickets = await this.service.searchTickets({
      dateSince: cursor,
      limit: this.options.pollLimit ?? 200,
      enrich: false,
    });

    const events: GlpiEvent[] = [];
    const isNew = (iso: string) => iso.length > 0 && iso > baseCursor;

    for (const t of tickets) {
      if (!Number.isInteger(t.id) || t.id <= 0) continue;

      const occurred = glpiDateToIso(t.updated_at);
      if (occurred) {
        events.push({
          type: "ticket.modified",
          ticket_id: t.id,
          itemtype: "Ticket",
          items_id: t.id,
          recordKey: `ticket:${t.id}:mod`,
          occurred_at: occurred,
          payload: {
            title: t.title,
            status: t.status,
            priority: t.priority,
            type: t.type,
            category: t.category,
            entity: t.entity,
          },
        });
      }

      // Suivis récents
      try {
        const fups = await this.service.getFollowups(t.id, false);
        for (const f of fups) {
          const fd = glpiDateToIso(f.updated_at ?? f.date);
          if (!isNew(fd)) continue;
          events.push({
            type: "followup.added",
            ticket_id: t.id,
            itemtype: "ITILFollowup",
            items_id: f.id > 0 ? f.id : t.id,
            recordKey: `followup:${f.id}`,
            occurred_at: fd,
            payload: {
              content: f.content,
              is_private: f.is_private,
              visibility: f.visibility,
              heading: f.heading,
            },
          });
        }
      } catch {
        /* ignore les erreurs par sous-élément */
      }

      // Solutions récentes
      try {
        const sols = await this.service.getSolutions(t.id, false);
        for (const s of sols) {
          const sd = glpiDateToIso(s.updated_at ?? s.date_creation);
          if (!isNew(sd)) continue;
          events.push({
            type: "solution.added",
            ticket_id: t.id,
            itemtype: "ITILSolution",
            items_id: s.id > 0 ? s.id : t.id,
            recordKey: `solution:${s.id}`,
            occurred_at: sd,
            payload: {
              content: s.content,
              approval_status: s.approval_status,
            },
          });
        }
      } catch {
        /* ignore */
      }
    }

    const inserted = this.store.insertIfNew(events);
    let maxSeen = baseCursor;
    for (const ev of events) {
      if (ev.occurred_at > maxSeen) maxSeen = ev.occurred_at;
    }
    if (maxSeen > baseCursor && maxSeen <= now.toISOString()) {
      this.store.setCursor(maxSeen);
    }
    if (inserted.length && this.options.onInsert) {
      this.options.onInsert(inserted);
    }
    return inserted;
  }
}
