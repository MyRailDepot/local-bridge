// Who is moving, from the running orders a loco address received (spec 2026-12-06-tco-train-tracking-design.md,
// « Moving »): the bridge's own orders and those the Z21 reports from other throttles.

/** A loco still rolls on its decoder's inertia after a stop order: it counts as moving this long. */
export const STOP_GRACE_MS = 10_000;

interface LastOrder {
  speed: number;
  /** When the speed went from non-zero to zero; null while moving or never moved. */
  stoppedAt: number | null;
}

export class TrainMotion {
  private readonly orders = new Map<number, LastOrder>();

  constructor(private readonly now: () => number = Date.now) {}

  recordSpeed(address: number, speed: number): void {
    const last = this.orders.get(address);
    if (speed > 0) { this.orders.set(address, { speed, stoppedAt: null }); return; }
    const wasMoving = last !== undefined && last.speed > 0;
    this.orders.set(address, { speed: 0, stoppedAt: wasMoving ? this.now() : (last?.stoppedAt ?? null) });
  }

  /** True when any of the addresses runs, or stopped less than STOP_GRACE_MS ago. */
  isMoving(addresses: number[]): boolean {
    const now = this.now();
    return addresses.some((a) => {
      const o = this.orders.get(a);
      if (!o) return false;
      if (o.speed > 0) return true;
      return o.stoppedAt !== null && now - o.stoppedAt < STOP_GRACE_MS;
    });
  }

  forget(address: number): void {
    this.orders.delete(address);
  }
}
