// Per-fork metering: wall time, exec count, bytes out. Pure logic, no SDK.
export interface ForkUsage {
  forkId: string;
  startedAt: number;
  endedAt?: number;
  execs: number;
  bytesOut: number;
  hibernations: number;
}
export class Meter {
  private usage = new Map<string, ForkUsage>();
  start(forkId: string, now = Date.now()): ForkUsage {
    const u: ForkUsage = { forkId, startedAt: now, execs: 0, bytesOut: 0, hibernations: 0 };
    this.usage.set(forkId, u);
    return u;
  }
  recordExec(forkId: string, bytesOut: number): void {
    const u = this.must(forkId);
    u.execs += 1;
    u.bytesOut += bytesOut;
  }
  recordHibernate(forkId: string): void {
    this.must(forkId).hibernations += 1;
  }
  end(forkId: string, now = Date.now()): ForkUsage {
    const u = this.must(forkId);
    u.endedAt = now;
    return u;
  }
  report(): ForkUsage[] {
    return [...this.usage.values()];
  }
  private must(forkId: string): ForkUsage {
    const u = this.usage.get(forkId);
    if (!u) throw new Error(`unknown fork ${forkId}`);
    return u;
  }
}
