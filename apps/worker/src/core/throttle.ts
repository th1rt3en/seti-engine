// A limit on how often one player can make the room work: a bucket of `burst` requests that fills up again at `perSecond`. It is kept in memory, so it
// starts full when the Durable Object wakes up; that is enough against a script that sends messages without a pause.
export class Throttle {
  private readonly buckets = new Map<string, { left: number; at: number }>();

  constructor(
    private readonly burst: number,
    private readonly perSecond: number,
  ) {}

  /** Takes one request of this player; false when there is none left. */
  take(who: string, now: number): boolean {
    const b = this.buckets.get(who) ?? { left: this.burst, at: now };
    const left = Math.min(this.burst, b.left + (Math.max(0, now - b.at) / 1000) * this.perSecond);
    this.buckets.set(who, { left: left >= 1 ? left - 1 : left, at: now });
    return left >= 1;
  }
}
