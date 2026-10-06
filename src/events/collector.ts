import type { GlpiService } from "../service/service.js";
import type { EventStore, GlpiEvent } from "./store.js";

export interface EventCollectorOptions {
  lookbackSec: number;
  onError?: (err: unknown) => void;
  /** Appelé après chaque passe avec les événements réellement nouveaux. */
  onInsert?: (events: StoredEventLike[]) => void;
}

/**
 * Collecteur d'événements GLPI par POLLING.
 *
 * Stratégie : interroger les tickets dont `date_mod` est postérieure au
 * curseur (moins un chevauchement glissant pour tolérer les écritures
 * simultanées), puis extraire les événements « fins » :
 *   - ticket.modified  : champs courants (statut, priorité, ...)
 *   - followup.added   : nouveaux suivis
 *   - solution.added   : nouvelles solutions
 * Chaque événement reçoit une empreinte et passe dans l'EventStore (dédup).
 * Le curseur (max date_mod vu) est persistant.
 *
 * C'est une brique remplaçable : on pourra la brancher plus tard sur le
 * Webhook natif GLPI 11 sans toucher au store ni à l'injection (même format
 * d'événement, même déduplication).
 */
/** Normalise une date GLPI ("2026-09-28 17:03:55", déjà heure locale serveur)
 * en ISO UTC pour comparer avec new Date().toISOString(). */
export function glpiDateToIso(glpi: string): string {
  if (!glpi) return "";
  // GLPI renvoie "YYYY-MM-DD HH:MM:SS" en heure LOCALE du serveur GLPI
  // (ici Europe/Paris, même fuseau que ce serveur MCP). On parse donc en
  // local, pas en UTC : new Date("2026-09-28 17:06:25") = heure locale.
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(glpi);
  if (!m) return glpi;
  const d = new Date(`${m[1]}T${m[2]}`); // interprétation locale
  return Number.isNaN(d.getTime()) ? glpi : d.toISOString();
}

export class GlpiEventCollector {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private service: GlpiService,
    private store: EventStore,
    private options: EventCollectorOptions,
  ) {}

  start(intervalSec: number): void {
    if (this.timer) return;
    // première passe immédiate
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

  /** Une passe de collecte. `now` injectable pour les tests. */
  async tick(now: Date = new Date()): Promise<StoredEventLike[]> {
    const baseCursor = this.store.getCursor(); // dernier « vu » réel
    const lookbackIso = new Date(now.getTime() - this.options.lookbackSec * 1000).toISOString();
    const cursor = baseCursor && baseCursor < lookbackIso ? baseCursor : lookbackIso;

    // Tickets modifiés depuis (curseur - lookback).
    // enrich:false — la collecte ne se sert que des identifiants bruts ; résoudre
    // les libellés de 200 lignes à chaque passe multiplierait les appels GLPI.
    const tickets = await this.service.searchTickets({
      dateSince: cursor,
      limit: 200,
      enrich: false,
    });

    const events: GlpiEvent[] = [];
    const isNew = (iso: string) => iso.length > 0 && iso > baseCursor;

    for (const t of tickets) {
      const id = Number(t["id"] ?? t["2"]);
      if (!Number.isFinite(id)) continue;

      const occurred = glpiDateToIso(String(t["date_mod"] ?? t["19"] ?? ""));
      if (occurred) {
        events.push({
          type: "ticket.modified",
          ticket_id: id,
          itemtype: "Ticket",
          items_id: id,
          recordKey: `ticket:${id}:mod`,
          occurred_at: occurred,
          payload: {
            status: t["status"] ?? t["12"],
            priority: t["priority"] ?? t["3"],
            type: t["type"] ?? t["14"],
            name: t["name"] ?? t["1"],
            category: t["itilcategories_id"] ?? t["31"],
          },
        });
      }

      // Suivis récents (date_mod du suivi > dernier vu).
      try {
        const fups = await this.service.getFollowups(id, false);
        for (const f of fups) {
          const fd = glpiDateToIso(String(f["date_mod"] ?? f["date"] ?? ""));
          const fid = Number(f["id"]);
          if (!isNew(fd)) continue;
          events.push({
            type: "followup.added",
            ticket_id: id,
            itemtype: "ITILFollowup",
            items_id: Number.isFinite(fid) ? fid : id,
            recordKey: `followup:${fid}`,
            occurred_at: fd,
            payload: {
              content: String(f["content"] ?? ""),
              users_id: f["users_id"] ?? null,
              is_private: Boolean(f["is_private"]),
            },
          });
        }
      } catch {
        /* ignore les erreurs par sous-élément */
      }

      // Solutions récentes.
      try {
        const sols = await this.service.getSolutions(id, false);
        for (const s of sols) {
          const sd = glpiDateToIso(String(s["date_mod"] ?? s["date"] ?? ""));
          const sid = Number(s["id"]);
          if (!isNew(sd)) continue;
          events.push({
            type: "solution.added",
            ticket_id: id,
            itemtype: "ITILSolution",
            items_id: Number.isFinite(sid) ? sid : id,
            recordKey: `solution:${sid}`,
            occurred_at: sd,
            payload: { content: String(s["content"] ?? "") },
          });
        }
      } catch {
        /* ignore */
      }
    }

    const inserted = this.store.insertIfNew(events);
    // On n'avance le curseur que sur des dates réelles (jamais dans le futur).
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

type StoredEventLike = ReturnType<EventStore["insertIfNew"]>[number];
