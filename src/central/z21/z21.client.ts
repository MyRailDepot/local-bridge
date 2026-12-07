import { EventEmitter } from 'node:events';
import { Logger } from '@nestjs/common';
import { Z21Client as Z21LibClient } from 'z21-client';
import type { FeedbackBus, OccupancyChannel } from 'z21-client';
import { EstopUnconfirmedError } from '../central.types';
import type { CentralStatus } from '../central.types';

/**
 * One `occupancy` update from the Z21, forwarded verbatim from z21-client.
 * `channels` carries an explicit `occupied` boolean per channel, so consumers
 * never have to infer "absent module = clear" the way the old S88 feed did.
 */
export interface OccupancyUpdate {
  bus: FeedbackBus;
  channels: OccupancyChannel[];
}

// Fast pings until the first connection is established
const CONNECT_PING_INTERVAL_MS = 5_000;
// If no events received for this long while connected, send one liveness ping
const IDLE_TIMEOUT_MS = 60_000;
// How long to wait for a pong before declaring the connection dead
const PONG_TIMEOUT_MS = 5_000;
// How long an e-stop waits for the Z21's LAN_X_BC_STOPPED broadcast. Kept well under the
// cab's 1 s per-attempt timeout so a missing confirmation still leaves room for a retry.
export const ESTOP_CONFIRM_TIMEOUT_MS = 400;

// Events that prove the Z21 is alive but don't confirm connection on their own.
// 'status', 'trackPower', and 'occupancy' are handled separately.
const LIVENESS_EVENTS = [
  'cvResult', 'broadcastFlags',
  'engineInfo', 'programmingMode', 'shortCircuit',
  'accessoryInfo', 'serialNumber',
] as const;

/**
 * The speed step in a LAN_X_LOCO_INFO speed byte (direction bit removed): 0 for stop and e-stop.
 * 14 and 128 steps: 0 stop, 1 e-stop, then step + 1. 28 steps: bit 4 is the low bit of a 5-bit
 * value whose 0-3 are stops.
 */
export function speedStep(raw: number, steps: number | 'unknown'): number {
  if (steps === 28) {
    const v = ((raw & 0x0F) << 1) | ((raw >> 4) & 1);
    return v <= 3 ? 0 : v - 3;
  }
  return raw <= 1 ? 0 : raw - 1;
}

/**
 * The LAN_X_SET_LOCO_DRIVE speed byte (direction bit excluded) for a DCC speed step: 0 stops,
 * 1 up to 14, 28 or 126 runs. The mirror of speedStep, so a running step is never sent as a stop
 * or an e-stop. 14 and 128 steps: step + 1, since 1 is the e-stop. 28 steps: the 5-bit value
 * step + 3, its low bit moved to bit 4 (Z21 LAN protocol v1.13, §4.2).
 */
export function speedByte(step: number, steps: 14 | 28 | 128): number {
  if (step <= 0) return 0;
  if (steps === 28) {
    const v = step + 3;
    return (v >> 1) | ((v & 1) << 4);
  }
  return step + 1;
}

export class Z21Client extends EventEmitter {
  private readonly logger = new Logger(Z21Client.name);
  private readonly lib: Z21LibClient;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout>  | null = null;
  private idleTimer: ReturnType<typeof setTimeout>  | null = null;
  private _status: CentralStatus = 'connecting';

  constructor(
    private readonly id: string,
    host: string,
    port: number = 21105,
    debug: boolean = false,
  ) {
    super();
    this.lib = new Z21LibClient(host, port, debug);

    // 'status' is the pong to our getStatus() ping — confirms connection.
    // The status string also encodes the initial track power state:
    // "Unknown Status" = 0x00 = normal operation = track power ON.
    this.lib.on('status', (payload: string) => {
      this.logger.debug(`[${this.id}] ← status: ${payload}`);
      this.clearPongTimer();
      this.onReceivedFromZ21();
      this.setStatus('connected');
      // Emergency Stop (LAN_X_SET_STOP) keeps track power ON — only "Track Voltage Off"
      // means the track is physically de-energised. Don't conflate the two.
      const on = payload !== 'Track Voltage Off';
      this.emit('trackPower', on);
      // Add the LocoNet + CAN detector broadcasts on top of the library default
      // (driving | rbus | railcom), so all three feedback buses are subscribed on (re)connect.
      this.lib.system.setBroadcastFlags({ loconetDetector: true, canDetector: true }).catch((err: unknown) => {
        this.logger.warn(`[${this.id}] setBroadcastFlags failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    });

    // 'occupancy' carries R-BUS / LocoNet / CAN track occupation data — forward the
    // payload so consumers can map (bus, module, channel) to block states.
    this.lib.on('occupancy', (update: OccupancyUpdate) => {
      this.logger.debug(`[${this.id}] ← occupancy: ${update.bus} ${update.channels.length} channel(s)`);
      this.onReceivedFromZ21();
      this.emit('occupancy', update);
    });

    // A subscribed loco's running order, whichever throttle gave it (LAN_X_LOCO_INFO): forwarded
    // as a speed step, stop and e-stop being 0, for the train tracking.
    this.lib.on('engineInfo', (info: { address: number; speed: number; speedSteps: number | 'unknown' }) => {
      this.onReceivedFromZ21();
      this.emit('engineInfo', { address: info.address, speed: speedStep(info.speed, info.speedSteps) });
    });

    // 'trackPower' fires on LAN_X_BC_TRACK_POWER_OFF/ON (physical power change).
    this.lib.on('trackPower', (value: string) => {
      this.logger.debug(`[${this.id}] ← trackPower: ${value}`);
      this.onReceivedFromZ21();
      this.emit('trackPower', value === 'on');
    });

    // 'stopped' fires on LAN_X_BC_STOPPED (0x81) — global E-STOP broadcast.
    // Track power stays ON; decoders halt until LAN_X_TRACK_POWER_ON is received.
    this.lib.on('stopped', () => {
      this.logger.debug(`[${this.id}] ← LAN_X_BC_STOPPED`);
      this.onReceivedFromZ21();
      this.emit('stopped');
    });

    // All other Z21 events: proof the connection is alive, reset idle timer
    for (const event of LIVENESS_EVENTS) {
      this.lib.on(event, () => {
        this.logger.debug(`[${this.id}] ← ${event}`);
        this.onReceivedFromZ21();
      });
    }

    this.lib.on('error', (err: unknown) => {
      // Protocol-level NACKs { code: "nack" | "nack-sc" | "invalid-payload", message }
      // are Z21 decoder responses, not connection failures — ignore them here.
      if (err !== null && typeof err === 'object' && 'code' in err) {
        this.logger.debug(`[${this.id}] protocol error (not a disconnect): ${JSON.stringify(err)}`);
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`[${this.id}] socket error → disconnecting: ${msg}`);
      this.stopIdleTimer();
      this.setStatus('error');
      this.startPingLoop();
    });

    // Start pinging rapidly until first connection
    this.startPingLoop();
  }

  get status(): CentralStatus { return this._status; }

  /** Access to the underlying library for programming operations. */
  get engines() { return this.lib.engines; }
  get system()  { return this.lib.system; }

  // Command methods reject when the command could not be sent, so the manager can
  // tell the cab that it reached no station. UDP gives no per-command acknowledgement.

  /** `speed` is a DCC speed step (0 stops, up to the loco's 14, 28 or 126), coded here for the Z21. */
  setLocoSpeed(address: number, speed: number, forward: boolean, engineSpeedSteps?: number): Promise<void> {
    // z21-client >= 2.1 returns the send promise (z21-client#17): it settles once the datagram
    // has left, without waiting for the station's answer (that comes through the broadcasts),
    // and rejects when it could not be sent. Callers that do not await it stay safe: the
    // library observes the promise itself.
    try {
      const steps = engineSpeedSteps === 14 || engineSpeedSteps === 28 ? engineSpeedSteps : 128;
      return this.lib.engines.setDriveEngine(address, speedByte(speed, steps), forward, steps);
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /** Asks the Z21 for a loco's info, which subscribes this client to its running orders. */
  subscribeLoco(address: number): Promise<void> {
    return this.lib.engines.getEngineInfo(address);
  }

  setTrackPower(on: boolean): Promise<void> {
    return on ? this.lib.system.setTrackPowerOn() : this.lib.system.setTrackPowerOff();
  }

  setLocoFunction(address: number, fn: number, active: boolean): Promise<void> {
    return this.lib.engines.setEngineFunctions(address, fn, active ? 'on' : 'off');
  }

  // Pulse duration for solenoid accessories. The DCC bus repeats each packet 2-4 times,
  // so we need to leave enough room for the deactivate to land cleanly before the next command.
  private static readonly TURNOUT_PULSE_MS = 150;

  // Per-address serialisation for momentary accessories.
  // activePulse: resolves when the in-flight pulse (activate + delay + deactivate) is done.
  // nextOutput: the output bit queued while a pulse is in flight — only the latest is kept.
  private readonly activePulse = new Map<number, Promise<void>>();
  private readonly nextOutput  = new Map<number, boolean>();

  setAccessory(address: number, active: boolean, momentary: boolean): void {
    if (!momentary) {
      // Steady-state accessories (light, signal, other): maintain the requested output level.
      // output=false → coil 1 (straight / inactive), output=true → coil 2 (diverging / active)
      this.lib.accessories.setBasicAccessory(address, active, active).catch((err: unknown) => {
        this.logger.warn(`[${this.id}] setAccessory(${address}, ${active}) failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      return;
    }

    if (this.activePulse.has(address)) {
      // A pulse is already running — replace any pending next command with the latest request.
      // This way rapid clicks never stack up, but the last intent is always honoured.
      this.nextOutput.set(address, active);
      return;
    }

    this.runPulse(address, active);
  }

  private runPulse(address: number, active: boolean): void {
    const output = active; // false → coil 1 (straight), true → coil 2 (diverging)
    const promise = this.lib.accessories.setBasicAccessory(address, output, true)
      .then(() => new Promise<void>(resolve => setTimeout(resolve, Z21Client.TURNOUT_PULSE_MS)))
      .then(() => this.lib.accessories.setBasicAccessory(address, output, false))
      .then(() => {
        this.activePulse.delete(address);
        const next = this.nextOutput.get(address);
        if (next !== undefined) {
          this.nextOutput.delete(address);
          this.runPulse(address, next);
        }
      })
      .catch((err: unknown) => {
        this.activePulse.delete(address);
        this.nextOutput.delete(address);
        this.logger.warn(`[${this.id}] setAccessory(${address}, ${active}) pulse failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    this.activePulse.set(address, promise);
  }

  setExtAccessory(address: number, aspectValue: number): void {
    this.lib.accessories.setExtAccessory(address, aspectValue).catch((err: unknown) => {
      this.logger.warn(`[${this.id}] setExtAccessory(${address}, ${aspectValue}) failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  /** Poll one R-BUS feedback group (0 = modules 1–10, 1 = modules 11–20). */
  pollRmbusGroup(groupIndex: 0 | 1): void {
    this.lib.system.getRmbusData(groupIndex).catch((err: unknown) => {
      this.logger.warn(`[${this.id}] pollRmbusGroup(${groupIndex}) failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  /** Poll all LocoNet occupancy detectors (SIC request — Digitrax / Blücher). */
  pollLoconetDetectors(): void {
    this.lib.system.getLoconetDetector(0x80).catch((err: unknown) => {
      this.logger.warn(`[${this.id}] pollLoconetDetectors failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  /** Poll all CAN occupancy detectors (broadcast NID). */
  pollCanDetectors(): void {
    this.lib.system.getCanDetector().catch((err: unknown) => {
      this.logger.warn(`[${this.id}] pollCanDetectors failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  private onReceivedFromZ21(): void {
    // Stop connect-phase pinging, switch to idle monitoring
    this.stopPingLoop();
    this.resetIdleTimer();
  }

  private startPingLoop(): void {
    if (this.pingTimer) return;
    this.ping();
    this.pingTimer = setInterval(() => this.ping(), CONNECT_PING_INTERVAL_MS);
  }

  private stopPingLoop(): void {
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    this.clearPongTimer();
  }

  private resetIdleTimer(): void {
    this.stopIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.logger.debug(`[${this.id}] idle for ${IDLE_TIMEOUT_MS}ms — pinging to verify`);
      this.startPingLoop();
    }, IDLE_TIMEOUT_MS);
  }

  private stopIdleTimer(): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
  }

  private ping(): void {
    this.logger.debug(`[${this.id}] → getStatus (status=${this._status})`);
    this.lib.system.getStatus().catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`[${this.id}] ping rejected: ${msg}`);
      this.setStatus('error');
    });
    this.pongTimer = setTimeout(() => {
      this.logger.warn(`[${this.id}] pong timeout after ${PONG_TIMEOUT_MS}ms`);
      this.setStatus('disconnected');
    }, PONG_TIMEOUT_MS);
  }

  private clearPongTimer(): void {
    if (this.pongTimer) { clearTimeout(this.pongTimer); this.pongTimer = null; }
  }

  private setStatus(next: CentralStatus): void {
    if (this._status === next) return;
    this.logger.log(`[${this.id}] ${this._status} → ${next}`);
    this._status = next;
    this.emit('status', next);
  }

  /**
   * Sends LAN_X_SET_STOP and resolves once the Z21 broadcasts LAN_X_BC_STOPPED.
   * Rejects on a send error, or with EstopUnconfirmedError when the broadcast does not
   * arrive within ESTOP_CONFIRM_TIMEOUT_MS. The listener is armed before sending so a
   * fast broadcast is never missed.
   */
  emergencyStop(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const onStopped = () => {
        if (timer) clearTimeout(timer);
        resolve();
      };
      const fail = (err: Error) => {
        if (timer) clearTimeout(timer);
        this.off('stopped', onStopped);
        reject(err);
      };
      this.once('stopped', onStopped);
      timer = setTimeout(() => {
        fail(new EstopUnconfirmedError(`[${this.id}] no LAN_X_BC_STOPPED within ${ESTOP_CONFIRM_TIMEOUT_MS}ms`));
      }, ESTOP_CONFIRM_TIMEOUT_MS);
      this.lib.system.emergencyStop().catch((err: unknown) => {
        fail(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  destroy(): void {
    this.stopPingLoop();
    this.stopIdleTimer();
    this.lib.close().catch(() => {});
  }
}
