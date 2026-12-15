import { randomUUID } from "node:crypto";
import { GlpiError } from "@pablo/glpi-api";

export interface PendingAction {
  id: string;
  kind: string; // ex: "ticket.update", "ticket.followup", "ticket.assign"
  summary: string; // titre court : "Modifier le ticket #12345"
  detail: string; // corps lisible, prêt pour la boîte de dialogue
  createdAt: number;
  expiresAt: number;
  /** Exécutable réel (appel GLPI) — uniquement déclenché par confirm(). */
  execute: () => Promise<unknown>;
}

export interface PendingActionView {
  id: string;
  kind: string;
  summary: string;
  detail: string;
  createdAt: number;
  expiresAt: number;
}

/**
 * Registre des actions d'écriture en attente de confirmation utilisateur.
 *
 * Principe de sécurité central de GLPIA : AUCUN outil d'écriture n'appelle
 * GLPI directement. Il enregistre ici une action « stagée » avec une
 * description lisible ; seule `confirm()` exécute réellement l'appel. Un LLM
 * qui invoque un outil d'écriture ne peut donc jamais provoquer une mutation
 * silencieuse : il ne produit qu'une entrée en attente, qui exige une
 * confirmation explicite (et expire sinon).
 */
export class ApprovalStore {
  private pending = new Map<string, PendingAction>();
  /** Ids déjà exécutés (pour distinguer « déjà utilisé » de « inconnu »). */
  private consumed = new Set<string>();
  /** Ids expirés (tombstone mémoire) pour distinguer « expiré » de « inconnu ». */
  private expired = new Set<string>();
  private ttlMs: number;

  constructor(ttlSec: number) {
    // Config impose déjà un plancher (GLPI_PENDING_TTL, min 10 s) ; ici on garde
    // la valeur brute (>=0) pour rester prévisible, y compris en test.
    this.ttlMs = Math.max(1, ttlSec) * 1000;
    if (ttlSec <= 0) this.ttlMs = 1000;
  }

  get size(): number {
    return this.pending.size;
  }

  stage(input: Omit<PendingAction, "id" | "createdAt" | "expiresAt">): PendingActionView {
    const now = Date.now();
    const action: PendingAction = {
      ...input,
      id: randomUUID(),
      createdAt: now,
      expiresAt: now + this.ttlMs,
    };
    this.pending.set(action.id, action);
    return this.toView(action);
  }

  /**
   * Exécute l'action en attente si elle existe et n'a pas expiré.
   * Lève une erreur si inconnue ou expirée (action supprimée dans ce cas).
   */
  async confirm(id: string): Promise<{ result: unknown; action: PendingActionView }> {
    const action = this.pending.get(id);
    if (!action) {
      if (this.consumed.has(id)) {
        throw new GlpiError("PENDING_ALREADY_USED", `Action en attente déjà exécutée : ${id}`);
      }
      if (this.expired.has(id)) {
        throw new GlpiError(
          "PENDING_EXPIRED",
          `Action en attente expirée (délai de ${this.ttlMs / 1000}s dépassé) : ${id}`,
        );
      }
      throw new GlpiError("PENDING_NOT_FOUND", `Action en attente inconnue : ${id}`);
    }
    if (Date.now() > action.expiresAt) {
      this.pending.delete(id);
      this.expired.add(id);
      throw new GlpiError(
        "PENDING_EXPIRED",
        `Action en attente expirée (délai de ${this.ttlMs / 1000}s dépassé) : ${id}`,
      );
    }
    this.pending.delete(id);
    this.consumed.add(id);
    const result = await action.execute();
    return { result, action: this.toView(action) };
  }

  /**
   * Confirme plusieurs actions en attente. Tous les ids doivent être déjà en
   * attente (aucun plan implicite) ; sinon rien n'est exécuté. Chaque action
   * est ensuite exécutée séparément et une erreur d'exécution est rapportée
   * pour l'action concernée sans masquer les autres.
   */
  async confirmMany(ids: string[]): Promise<
    Array<{
      pending_id: string;
      ok: boolean;
      action?: PendingActionView;
      result?: unknown;
      error?: string;
    }>
  > {
    const now = Date.now();
    for (const id of ids) {
      const action = this.pending.get(id);
      if (!action) {
        if (this.consumed.has(id)) {
          throw new GlpiError("PENDING_ALREADY_USED", `Action en attente déjà exécutée : ${id}`);
        }
        if (this.expired.has(id)) {
          throw new GlpiError(
            "PENDING_EXPIRED",
            `Action en attente expirée (délai de ${this.ttlMs / 1000}s dépassé) : ${id}`,
          );
        }
        throw new GlpiError("PENDING_NOT_FOUND", `Action en attente inconnue : ${id}`);
      }
      if (now > action.expiresAt) {
        this.pending.delete(id);
        this.expired.add(id);
        throw new GlpiError(
          "PENDING_EXPIRED",
          `Action en attente expirée (délai de ${this.ttlMs / 1000}s dépassé) : ${id}`,
        );
      }
    }
    const out: Array<{ pending_id: string; ok: boolean; action?: PendingActionView; result?: unknown; error?: string }> = [];
    for (const id of ids) {
      const action = this.pending.get(id)!;
      this.pending.delete(id);
      this.consumed.add(id);
      try {
        const result = await action.execute();
        out.push({ pending_id: id, ok: true, action: this.toView(action), result });
      } catch (err) {
        out.push({
          pending_id: id,
          ok: false,
          action: this.toView(action),
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return out;
  }

  cancel(id: string): boolean {
    return this.pending.delete(id);
  }

  /** Annule une action en attente et explique pourquoi si elle est introuvable. */
  cancelWithReason(id: string): { cancelled: boolean; reason?: string } {
    const action = this.pending.get(id);
    if (!action) {
      return {
        cancelled: false,
        reason: this.consumed.has(id)
          ? "PENDING_ALREADY_USED"
          : this.expired.has(id)
            ? "PENDING_EXPIRED"
            : "PENDING_NOT_FOUND",
      };
    }
    if (Date.now() > action.expiresAt) {
      this.pending.delete(id);
      this.expired.add(id);
      return { cancelled: false, reason: "PENDING_EXPIRED" };
    }
    this.pending.delete(id);
    return { cancelled: true };
  }

  list(): PendingActionView[] {
    this.purgeExpired();
    return [...this.pending.values()].map((a) => this.toView(a));
  }

  get(id: string): PendingActionView | null {
    const a = this.pending.get(id);
    return a ? this.toView(a) : null;
  }

  private purgeExpired(): void {
    const now = Date.now();
    for (const [k, v] of this.pending) {
      if (now > v.expiresAt) {
        this.pending.delete(k);
        this.expired.add(k);
      }
    }
  }

  private toView(a: PendingAction): PendingActionView {
    return {
      id: a.id,
      kind: a.kind,
      summary: a.summary,
      detail: a.detail,
      createdAt: a.createdAt,
      expiresAt: a.expiresAt,
    };
  }
}
