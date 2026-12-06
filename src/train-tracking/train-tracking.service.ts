// Follows placed trains from block to block (spec 2026-12-06-tco-train-tracking-design.md). Fed by
// the block states, the session (trains, turnouts, the cab's speed orders) and the running orders
// the Z21 reports for the watched addresses; the result lives in the session, broadcast with it.
import { ConflictException, Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import type { BlockStateValue } from '../protocol/block.types';
import type { DriveSession, TrainTracking } from '../protocol/train.types';
import { CentralManagerService } from '../central/central-manager.service';
import { DriveSessionService } from '../drive-session/drive-session.service';
import { SensorSessionService } from '../sensor-session/sensor-session.service';
import { applyBlockChange, place, prune, unplace } from './tracking-logic';
import { TrainMotion } from './train-motion';

const EMPTY: TrainTracking = { trains: [], doubtful: [] };

@Injectable()
export class TrainTrackingService implements OnModuleInit {
  private tracking: TrainTracking = EMPTY;
  private states = new Map<string, BlockStateValue>();
  private blockIds = new Set<string>();
  /** Each train's last speed step from the cab, to record only what changed. */
  private cabSpeeds = new Map<string, number>();
  private motion = new TrainMotion();

  constructor(
    private readonly session: DriveSessionService,
    private readonly sensors: SensorSessionService,
    private readonly centrals: CentralManagerService,
  ) {}

  onModuleInit(): void {
    this.sensors.blockChange$.subscribe((states) => {
      const layout = new Set(this.sensors.getBlocks().map((b) => b.id));
      const relaid = layout.size !== this.blockIds.size || [...layout].some((id) => !this.blockIds.has(id));
      this.blockIds = layout;
      let next = relaid ? this.pruned(this.tracking) : this.tracking;
      const now = new Map(states.map((s) => [s.blockId, s.state] as const));
      const ctx = {
        blocks: this.sensors.getBlocks(),
        accessories: new Map((this.session.getSession().accessories ?? []).map((a) => [a.id, a] as const)),
        isMoving: (trainId: string) => this.isMoving(trainId),
        occupied: (blockId: string) => now.get(blockId) === 'occupied',
      };
      for (const [blockId, to] of now) {
        const from = this.states.get(blockId) ?? 'unknown';
        if (from !== to) next = applyBlockChange(next, { blockId, from, to }, ctx);
      }
      this.states = now;
      this.publish(next);
    });

    this.session.change$.subscribe((session) => this.onSession(session));

    this.centrals.engineInfo$.subscribe(({ address, speed }) => this.motion.recordSpeed(address, speed));
  }

  /** Places a train on an occupied (or doubtful) block. 404 unknown train or block, 409 not occupied. */
  place(trainId: string, blockId: string): void {
    if (!this.session.getSession().trains.some((t) => t.id === trainId)) throw new NotFoundException('Unknown train');
    const state = this.sensors.getBlockStates().find((s) => s.blockId === blockId)?.state;
    if (state === undefined) throw new NotFoundException('Unknown block');
    if (state !== 'occupied') throw new ConflictException('The block is not occupied');
    this.publish(place(this.tracking, trainId, blockId));
  }

  unplace(trainId: string): void {
    if (!this.session.getSession().trains.some((t) => t.id === trainId)) throw new NotFoundException('Unknown train');
    this.publish(unplace(this.tracking, trainId));
  }

  private onSession(session: DriveSession): void {
    if (session.infraId === null) {
      this.tracking = EMPTY;
      this.cabSpeeds.clear();
      if (session.tracking !== undefined) this.session.setTracking(undefined);
      return;
    }
    for (const train of session.trains) {
      const step = train.speedStep ?? 0;
      if (this.cabSpeeds.get(train.id) === step) continue;
      this.cabSpeeds.set(train.id, step);
      for (const loco of train.locos) this.motion.recordSpeed(loco.dccAddress, step);
    }
    this.publish(this.pruned(this.tracking));
  }

  private pruned(tracking: TrainTracking): TrainTracking {
    const trainIds = new Set(this.session.getSession().trains.map((t) => t.id));
    return prune(tracking, { trainIds, blockIds: this.blockIds });
  }

  private isMoving(trainId: string): boolean {
    const train = this.session.getSession().trains.find((t) => t.id === trainId);
    return train !== undefined && this.motion.isMoving(train.locos.map((l) => l.dccAddress));
  }

  /** Keeps the tracking, puts it in the session when it changed, watches the placed trains. */
  private publish(next: TrainTracking): void {
    this.tracking = next;
    const session = this.session.getSession();
    if (session.infraId === null) return;
    if (JSON.stringify(session.tracking) === JSON.stringify(next)) return;
    const placed = new Set(next.trains.map((t) => t.trainId));
    this.centrals.watchLocos(session.trains.filter((t) => placed.has(t.id)).flatMap((t) => t.locos.map((l) => l.dccAddress)));
    this.session.setTracking(next);
  }
}
