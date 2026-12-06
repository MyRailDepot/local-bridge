import { Injectable } from '@nestjs/common';
import { Subject } from 'rxjs';
import type { Block, BlockState, BlockStateValue } from '../protocol/block.types';
import type { FeedbackBus, Sensor, SensorState, SensorStateValue } from '../protocol/sensor.types';
import type { OccupancyUpdate } from '../central/z21/z21.client';

/**
 * Which feedback buses of one station need an explicit poll on load, and which R-BUS groups to
 * ask for. R-BUS only ever has two groups (modules 1–10 and 11–20).
 */
export interface PollPlan {
  rbusGroups: (0 | 1)[];
  loconet: boolean;
  can: boolean;
}

/**
 * How long an occupancy sensor keeps showing "on" after its detector reports free.
 *
 * Current-sensing S88 detectors chatter at insulated block joints: as a loco crosses, contact
 * makes/breaks for a few hundred ms and the two adjacent detectors trade the current back and
 * forth. The Z21 reports every transition raw. Holding the free edge for a bit lets a re-occupy
 * cancel it, so a sensor never flickers off during a hand-off. On is always applied immediately.
 * A contact sensor (a pulse by nature) is never held.
 *
 * TODO(backlog): make this configurable, per sensor.
 */
export const RELEASE_DELAY_MS = 700;

/**
 * The sensors and blocks of the infra being driven, and their live state.
 *
 * A sensor's state comes from its station's occupancy reports. A block's state is derived from
 * its sensors: occupied when an occupancy sensor is on, free when every sensor is off, unknown
 * otherwise. A sensor is unknown while its station is not connected and until the station first
 * reports it: what we do not know is never shown as free.
 */
@Injectable()
export class SensorSessionService {
  readonly sensorChange$ = new Subject<SensorState[]>();
  readonly blockChange$  = new Subject<BlockState[]>();

  private sensors = new Map<string, Sensor>();
  private blocks: Block[] = [];
  // `${centralId}:${bus}:${module}:${channel}` → sensor id. An index for O(1) lookup only.
  private readonly lookup = new Map<string, string>();
  private readonly states = new Map<string, SensorStateValue>();
  private connectedCentrals = new Set<string>();

  // Occupancy sensors that reported off and are waiting out RELEASE_DELAY_MS. One shared timer
  // flushes them together so a multi-sensor release still broadcasts once.
  private readonly pendingReleases = new Set<string>();
  private releaseTimer: ReturnType<typeof setTimeout> | undefined;

  private lastSensorJson = '';
  private lastBlockJson = '';

  private static key(centralId: string, bus: FeedbackBus, module: number, channel: number): string {
    return `${centralId}:${bus}:${module}:${channel}`;
  }

  /**
   * Load the infra's sensors and blocks. States already known are carried over: a PWA reload
   * pushes the layout again, and the Z21 sends nothing while nothing moves, so resetting would
   * lose a train standing still. A new sensor starts unknown, until its station answers the
   * poll that follows (see getPollPlans).
   */
  setLayout(sensors: Sensor[], blocks: Block[]): void {
    const previous = new Map(this.states);
    this.cancelPendingReleases();
    this.sensors = new Map();
    this.lookup.clear();
    this.states.clear();
    for (const sensor of sensors) {
      const k = SensorSessionService.key(sensor.centralId, sensor.bus, sensor.module, sensor.channel);
      // The same input declared twice: keep the first, the PWA prevents it anyway.
      if (this.lookup.has(k) || this.sensors.has(sensor.id)) continue;
      this.lookup.set(k, sensor.id);
      this.sensors.set(sensor.id, sensor);
      const known = previous.get(sensor.id);
      this.states.set(sensor.id, this.connectedCentrals.has(sensor.centralId) && known ? known : 'unknown');
    }
    this.blocks = blocks;
    this.emit(true);
  }

  /**
   * The stations currently connected with the feedback role. A station that drops makes its
   * sensors unknown at once; one that comes back leaves them unknown until it reports (the
   * gateway polls it).
   */
  setConnectedCentrals(centralIds: Iterable<string>): void {
    this.connectedCentrals = new Set(centralIds);
    let changed = false;
    for (const [id, sensor] of this.sensors) {
      if (!this.connectedCentrals.has(sensor.centralId) && this.states.get(id) !== 'unknown') {
        this.states.set(id, 'unknown');
        this.pendingReleases.delete(id);
        changed = true;
      }
    }
    if (changed) this.emit();
  }

  /**
   * Apply an occupancy update from one station. Every channel in the update carries an explicit
   * `occupied` flag, so a channel we track is set directly. Channels mapped to no sensor are
   * ignored.
   */
  processOccupancy(centralId: string, update: OccupancyUpdate): void {
    let changed = false;
    for (const ch of update.channels) {
      const id = this.lookup.get(SensorSessionService.key(centralId, update.bus, ch.address, ch.channel));
      if (id === undefined) continue;
      const sensor = this.sensors.get(id)!;
      const current = this.states.get(id);
      if (ch.occupied) {
        if (this.pendingReleases.delete(id) && this.pendingReleases.size === 0) this.stopReleaseTimer();
        if (current !== 'on') { this.states.set(id, 'on'); changed = true; }
      } else if (current === 'on' && sensor.kind === 'occupancy') {
        // Free is held: remember it and let the shared timer flush it later.
        this.pendingReleases.add(id);
        if (this.releaseTimer === undefined) {
          this.releaseTimer = setTimeout(() => this.flushReleases(), RELEASE_DELAY_MS);
          this.releaseTimer.unref?.();
        }
      } else if (current !== 'off') {
        this.states.set(id, 'off');
        changed = true;
      }
    }
    if (changed) this.emit();
  }

  /** Per station, what to poll so every loaded sensor gets its current state. */
  getPollPlans(): Map<string, PollPlan> {
    const plans = new Map<string, PollPlan>();
    for (const { centralId, bus, module } of this.sensors.values()) {
      let plan = plans.get(centralId);
      if (!plan) { plan = { rbusGroups: [], loconet: false, can: false }; plans.set(centralId, plan); }
      if (bus === 'rbus') {
        const group = module <= 10 ? 0 : 1;
        if (!plan.rbusGroups.includes(group)) plan.rbusGroups.push(group);
      } else if (bus === 'loconet') {
        plan.loconet = true;
      } else {
        plan.can = true;
      }
    }
    return plans;
  }

  /**
   * Track power went off: current-sensing detectors see no current, so the sensors that were on
   * fall off. Unknown ones stay unknown.
   */
  resetStates(): void {
    this.cancelPendingReleases();
    let changed = false;
    for (const [id, state] of this.states) {
      if (state === 'on') { this.states.set(id, 'off'); changed = true; }
    }
    if (changed) this.emit();
  }

  clear(): void {
    this.cancelPendingReleases();
    if (this.sensors.size === 0 && this.blocks.length === 0) return;
    this.sensors = new Map();
    this.blocks = [];
    this.lookup.clear();
    this.states.clear();
    this.emit(true);
  }

  getSensorStates(): SensorState[] {
    return Array.from(this.states, ([sensorId, state]) => ({ sensorId, state }));
  }

  /** The layout's blocks, with their connections (the train tracking walks them). */
  getBlocks(): Block[] {
    return this.blocks;
  }

  getBlockStates(): BlockState[] {
    return this.blocks.map(block => {
      const ids = block.sensors.map(s => s.sensorId);
      const states = ids.map(id => this.states.get(id) ?? 'unknown');
      const activeSensorIds = ids.filter((_, i) => states[i] === 'on');
      const occupancyOn = ids.some((id, i) => states[i] === 'on' && this.sensors.get(id)?.kind === 'occupancy');
      const state: BlockStateValue =
        occupancyOn ? 'occupied'
        : ids.length === 0 || states.includes('unknown') ? 'unknown'
        : 'free';
      return { blockId: block.id, state, occupied: state === 'occupied', activeSensorIds };
    });
  }

  /** Apply every pending release at once, in a single emission. */
  private flushReleases(): void {
    this.releaseTimer = undefined;
    let changed = false;
    for (const id of this.pendingReleases) {
      if (this.states.get(id) === 'on') { this.states.set(id, 'off'); changed = true; }
    }
    this.pendingReleases.clear();
    if (changed) this.emit();
  }

  private stopReleaseTimer(): void {
    if (this.releaseTimer !== undefined) {
      clearTimeout(this.releaseTimer);
      this.releaseTimer = undefined;
    }
  }

  private cancelPendingReleases(): void {
    this.stopReleaseTimer();
    this.pendingReleases.clear();
  }

  /** Broadcast what changed; `force` broadcasts both, as after a new layout. */
  private emit(force = false): void {
    const sensors = this.getSensorStates();
    const blocks = this.getBlockStates();
    const sensorJson = JSON.stringify(sensors);
    const blockJson = JSON.stringify(blocks);
    if (force || sensorJson !== this.lastSensorJson) this.sensorChange$.next(sensors);
    if (force || blockJson !== this.lastBlockJson) this.blockChange$.next(blocks);
    this.lastSensorJson = sensorJson;
    this.lastBlockJson = blockJson;
  }
}
