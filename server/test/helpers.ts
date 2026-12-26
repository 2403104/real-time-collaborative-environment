/** Random numbers that are the same in every run with the same seed. */
export class Random {
  constructor(private state: number) {}

  next(): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** 0 <= result < limit */
  int(limit: number): number {
    return Math.floor(this.next() * limit);
  }

  chance(probability: number): boolean {
    return this.next() < probability;
  }
}

/** How often random tests are repeated: SEEDS=5000 npm test */
export const SEEDS = parseInt(process.env.SEEDS || "300", 10);
/** Number of the first run, to repeat a failed one: FIRST_SEED=1234 SEEDS=1 npm test */
export const FIRST_SEED = parseInt(process.env.FIRST_SEED || "0", 10);
