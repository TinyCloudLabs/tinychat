// Owner visits: at most one at a time per owner, a few owners at once. A visit still going after `slotMs` hands its
// slot to the next owner and carries on, so a slow owner is only slow for itself.
export class OwnerVisits {
  readonly #visits = new Map<string, Promise<void>>();
  /** Owners waiting for a slot, in order. `true` starts the visit; `false` drops it. */
  readonly #waiting = new Map<string, (go: boolean) => void>();
  #free: number;
  constructor(slots: number, private readonly slotMs: number) { this.#free = slots; }

  /** Starts a visit, or returns the one already waiting or running for this owner. Never rejects. */
  start(owner: string, visit: () => Promise<void>): Promise<void> {
    const current = this.#visits.get(owner);
    if (current) return current;
    const done = this.#run(owner, visit).catch(() => {}).finally(() => { this.#visits.delete(owner); });
    this.#visits.set(owner, done);
    return done;
  }

  /** Drops this owner's visit if it is still waiting, and resolves once none is running. */
  async settle(owner: string): Promise<void> {
    const waiting = this.#waiting.get(owner);
    this.#waiting.delete(owner);
    waiting?.(false);
    await this.#visits.get(owner);
  }

  async #run(owner: string, visit: () => Promise<void>): Promise<void> {
    if (this.#free > 0) this.#free--;
    else if (!(await new Promise<boolean>(resolve => this.#waiting.set(owner, resolve)))) return;
    let held = true;
    // The next waiting owner takes the slot over directly; otherwise it is free again.
    const release = () => {
      if (!held) return;
      held = false;
      const next = this.#waiting.entries().next().value;
      if (!next) { this.#free++; return; }
      this.#waiting.delete(next[0]);
      next[1](true);
    };
    const timer = setTimeout(release, this.slotMs);
    try { await visit(); } finally { clearTimeout(timer); release(); }
  }
}
