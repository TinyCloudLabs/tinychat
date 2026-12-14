// Learned rates: how often, and how fast, the owner acts on an agent's cards or a card type. Recent visits count more
// (two-week half-life), and a rate with little history stays close to the owner's overall rate.

const DAY_MS = 86_400_000;
export const AFFINITY_HALF_LIFE_MS = 14 * DAY_MS;
/** How many cards of history the overall rate is worth when a key has little of its own. */
export const AFFINITY_PRIOR_WEIGHT = 4;

interface Decayed {
  weight: number;
  value: number;
  atMs: number;
}

/** key, weight, value, time of the last change. */
export type DecayedRow = [key: string, weight: number, value: number, atMs: number];

export interface AffinitySnapshot {
  rates: DecayedRow[];
  speeds: DecayedRow[];
}

/** One card whose outcome is known. */
export interface AffinityEvent {
  agent: string;
  cardType: string;
  windowId: string;
  /** 1 acted on, 0 left alone. */
  acted: number;
  /** Hours from posting to the owner's action; only for cards acted on. */
  hoursToAct?: number;
}

const decay = (entry: Decayed, atMs: number) => 2 ** (-Math.max(0, atMs - entry.atMs) / AFFINITY_HALF_LIFE_MS);

class DecayedMeans {
  private readonly entries = new Map<string, Decayed>();

  add(key: string, value: number, atMs: number): void {
    const entry = this.entries.get(key) ?? { weight: 0, value: 0, atMs };
    const factor = decay(entry, atMs);
    this.entries.set(key, { weight: entry.weight * factor + 1, value: entry.value * factor + value, atMs: Math.max(atMs, entry.atMs) });
  }

  snapshot(): DecayedRow[] {
    return [...this.entries].map(([key, entry]) => [key, entry.weight, entry.value, entry.atMs]);
  }

  restore(rows: readonly DecayedRow[]): void {
    for (const [key, weight, value, atMs] of rows) this.entries.set(key, { weight, value, atMs });
  }

  mean(key: string, atMs: number, prior: number): number {
    const entry = this.entries.get(key);
    const factor = entry ? decay(entry, atMs) : 0;
    return ((entry?.value ?? 0) * factor + prior * AFFINITY_PRIOR_WEIGHT) / ((entry?.weight ?? 0) * factor + AFFINITY_PRIOR_WEIGHT);
  }
}

export interface Affinities {
  agentRate: number;
  agentSpeed: number;
  cardTypeRate: number;
  windowAgentRate: number;
}

/** Feed it events in time order; a reading at `atMs` uses only what was added before. */
export class AffinityState {
  private readonly rates = new DecayedMeans();
  private readonly speeds = new DecayedMeans();

  static from(snapshot: AffinitySnapshot): AffinityState {
    const state = new AffinityState();
    state.rates.restore(snapshot.rates);
    state.speeds.restore(snapshot.speeds);
    return state;
  }

  snapshot(): AffinitySnapshot {
    return { rates: this.rates.snapshot(), speeds: this.speeds.snapshot() };
  }

  observe(event: AffinityEvent, atMs: number): void {
    for (const key of ["all", `agent\0${event.agent}`, `type\0${event.cardType}`, `window\0${event.windowId}\0${event.agent}`]) {
      this.rates.add(key, event.acted, atMs);
    }
    if (event.hoursToAct !== undefined) {
      const speed = 1 / (1 + Math.max(0, event.hoursToAct) / 24);
      this.speeds.add("all", speed, atMs);
      this.speeds.add(`agent\0${event.agent}`, speed, atMs);
    }
  }

  read(target: { agent: string; cardType: string; windowId: string }, atMs: number): Affinities {
    const overall = this.rates.mean("all", atMs, 0.5);
    const overallSpeed = this.speeds.mean("all", atMs, 0.5);
    const agentRate = this.rates.mean(`agent\0${target.agent}`, atMs, overall);
    return {
      agentRate,
      agentSpeed: this.speeds.mean(`agent\0${target.agent}`, atMs, overallSpeed),
      cardTypeRate: this.rates.mean(`type\0${target.cardType}`, atMs, overall),
      // An agent with no history in this part of the day keeps its overall rate.
      windowAgentRate: this.rates.mean(`window\0${target.windowId}\0${target.agent}`, atMs, agentRate),
    };
  }
}
