import { Injectable, OnModuleDestroy, OnModuleInit, Logger } from '@nestjs/common';
import { Subject } from 'rxjs';
import { getBridgeConfig } from '../bridge-config';
import { CentralCommandError, EstopUnconfirmedError } from './central.types';
import { ALL_CENTRAL_ROLES } from './central.types';
import type { CentralConfig, CentralConnectionStatus, CentralRole, CentralStatus } from './central.types';
import { Z21Client } from './z21/z21.client';
import type { OccupancyUpdate } from './z21/z21.client';
import type { PollPlan } from '../sensor-session/sensor-session.service';
import { DemoCentralClient } from './demo-central.client';

const DEMO_MODE = process.env['DEMO_MODE'] === 'true';
/** Loco addresses a Z21 keeps subscribed per client (LAN_X_GET_LOCO_INFO). */
const MAX_WATCHED_LOCOS = 16;

// Both Z21Client and DemoCentralClient share the same duck-type interface.
type AnyClient = Z21Client | DemoCentralClient;

/** An occupancy update, with the station it came from. */
export interface CentralOccupancy {
  centralId: string;
  update: OccupancyUpdate;
}

@Injectable()
export class CentralManagerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CentralManagerService.name);
  private readonly clients = new Map<string, AnyClient>();
  private readonly statuses = new Map<string, CentralConnectionStatus>();

  readonly statusChange$ = new Subject<CentralConnectionStatus[]>();
  readonly trackPower$   = new Subject<boolean>();
  // Only from stations with the feedback role.
  readonly occupancy$    = new Subject<CentralOccupancy>();
  // Running orders of the watched loco addresses, from drive stations (train tracking).
  readonly engineInfo$   = new Subject<{ address: number; speed: number }>();

  /** The loco addresses the train tracking watches, at most MAX_WATCHED_LOCOS. */
  private watched: number[] = [];
  private watchLimitWarned = false;

  onModuleInit(): void {
    const { centralConfigs } = getBridgeConfig();

    for (const config of centralConfigs) {
      if (DEMO_MODE) {
        this.initDemoClient(config);
      } else {
        this.initZ21Client(config);
      }
    }

    // No centrals configured in demo mode → inject a standalone demo central
    if (DEMO_MODE && centralConfigs.length === 0) {
      this.initDemoClient({ id: 'demo', name: 'Demo Z21', type: 'z21', role: [...ALL_CENTRAL_ROLES] });
    }

    this.logger.log(`Managing ${this.clients.size} central(s)${DEMO_MODE ? ' [DEMO MODE]' : ''}.`);
  }

  onModuleDestroy(): void {
    for (const client of this.clients.values()) client.destroy();
  }

  getAll(): CentralConnectionStatus[] {
    return Array.from(this.statuses.values());
  }

  getClient(centralId: string): AnyClient | undefined {
    return this.clients.get(centralId);
  }

  hasRole(centralId: string, role: CentralRole): boolean {
    return this.statuses.get(centralId)?.role.includes(role) ?? false;
  }

  // Drive commands resolve once at least one connected station took the command and
  // reject with a CentralCommandError otherwise (see sendToConnected).

  setLocoSpeed(address: number, speed: number, forward: boolean, engineSpeedSteps?: number): Promise<void> {
    return this.sendToConnected(`setLocoSpeed(${address})`, 'drive', c => c.setLocoSpeed(address, speed, forward, engineSpeedSteps));
  }

  setTrackPower(on: boolean): Promise<void> {
    return this.sendToConnected(`setTrackPower(${on})`, 'drive', c => c.setTrackPower(on));
  }

  setLocoFunction(address: number, fn: number, active: boolean): Promise<void> {
    return this.sendToConnected(`setLocoFunction(${address}, F${fn})`, 'drive', c => c.setLocoFunction(address, fn, active));
  }

  /** A connected central takes this role's commands (accessory commands are sent unanswered). */
  hasCentralFor(role: CentralRole): boolean {
    return !this.connectedClients(role)[Symbol.iterator]().next().done;
  }

  /**
   * The loco addresses whose running orders the train tracking needs, from whichever throttle.
   * New ones are subscribed on every connected drive station now; all of them again when a
   * station (re)connects. A Z21 keeps 16 per client: past that, the rest are not watched.
   */
  watchLocos(addresses: number[]): void {
    const unique = [...new Set(addresses)];
    if (unique.length > MAX_WATCHED_LOCOS && !this.watchLimitWarned) {
      this.logger.warn(`${unique.length} locos to watch, a Z21 keeps ${MAX_WATCHED_LOCOS}: the others are tracked from MyRailDepot's own orders only.`);
      this.watchLimitWarned = true;
    }
    const next = unique.slice(0, MAX_WATCHED_LOCOS);
    const added = next.filter((a) => !this.watched.includes(a));
    this.watched = next;
    for (const [id, client] of this.connectedClients('drive')) this.subscribeLocos(id, client, added);
  }

  private subscribeLocos(id: string, client: AnyClient, addresses: number[]): void {
    for (const address of addresses) {
      client.subscribeLoco(address).catch((err: unknown) => {
        this.logger.warn(`[${id}] subscribeLoco(${address}) failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  }

  setAccessoryOutput(dccAddress: number, activate: boolean, momentary: boolean): void {
    for (const [, client] of this.connectedClients('accessories')) client.setAccessory(dccAddress, activate, momentary);
  }

  setExtendedAccessory(dccAddress: number, aspectValue: number): void {
    // DCC address 2044 is reserved for the extended emergency stop broadcast — never send it.
    if (dccAddress < 1 || dccAddress > 2043) {
      this.logger.error(`setExtendedAccessory: dccAddress ${dccAddress} out of range 1–2043 — command dropped.`);
      return;
    }
    for (const [, client] of this.connectedClients('accessories')) client.setExtAccessory(dccAddress, aspectValue);
  }

  /**
   * Run each station's poll plan, on the connected feedback stations it names. The station
   * answers with occupancy events, which give the sensors their current state.
   */
  executePollPlans(plans: ReadonlyMap<string, PollPlan>): void {
    for (const [id, client] of this.connectedClients('feedback')) {
      const plan = plans.get(id);
      if (!plan) continue;
      for (const groupIndex of plan.rbusGroups) client.pollRmbusGroup(groupIndex);
      if (plan.loconet) client.pollLoconetDetectors();
      if (plan.can) client.pollCanDetectors();
    }
  }

  private *connectedClients(role: CentralRole): Iterable<[string, AnyClient]> {
    for (const entry of this.clients) {
      if (entry[1].status === 'connected' && this.hasRole(entry[0], role)) yield entry;
    }
  }

  /** E-stop on every connected drive station in parallel; resolves once one of them confirmed it. */
  async emergencyStopAll(): Promise<void> {
    await this.sendToConnected('E-STOP', 'drive', c => c.emergencyStop());
    this.logger.warn('E-STOP confirmed.');
  }

  /**
   * Sends one command to every connected station with the role, in parallel.
   * Resolves when at least one station took it. Rejects with NO_CENTRAL when none is
   * connected, ESTOP_UNCONFIRMED when every station sent the e-stop but none confirmed it,
   * CENTRAL_SEND_FAILED otherwise. Each failure is logged with its station id.
   */
  private async sendToConnected(
    label: string,
    role: CentralRole,
    send: (client: AnyClient) => Promise<void>,
  ): Promise<void> {
    const ids = Array.from(this.connectedClients(role));
    if (ids.length === 0) {
      this.logger.warn(`${label}: no ${role} command station connected.`);
      throw new CentralCommandError('NO_CENTRAL', `No ${role} command station connected`);
    }
    const results = await Promise.allSettled(ids.map(([, c]) => {
      try { return send(c); } catch (err) { return Promise.reject(err); }
    }));
    const failures: unknown[] = [];
    results.forEach((r, i) => {
      if (r.status === 'rejected') {
        failures.push(r.reason);
        const msg = r.reason instanceof Error ? r.reason.message : String(r.reason);
        this.logger.warn(`[${ids[i]![0]}] ${label} failed: ${msg}`);
      }
    });
    if (failures.length < results.length) return;
    if (failures.every(f => f instanceof EstopUnconfirmedError)) {
      throw new CentralCommandError('ESTOP_UNCONFIRMED', 'No command station confirmed the emergency stop');
    }
    throw new CentralCommandError('CENTRAL_SEND_FAILED', 'The command could not be sent to any command station');
  }

  private initZ21Client(config: CentralConfig): void {
    this.statuses.set(config.id, { id: config.id, name: config.name, type: config.type, role: config.role, status: 'connecting' });

    if (config.type !== 'z21') {
      this.logger.warn(`Unknown central type "${config.type}" for "${config.name}" — skipped.`);
      this.setStatus(config.id, 'error');
      return;
    }

    const z21Debug = process.env['Z21_DEBUG'] === 'true';
    const client = new Z21Client(config.id, config.network.host, config.network.port, z21Debug);
    client.on('status', (s: CentralStatus) => {
      this.logger.log(`[${config.name}] ${s}`);
      this.setStatus(config.id, s);
    });
    client.on('trackPower', (on: boolean) => {
      this.logger.log(`[${config.name}] trackPower: ${on ? 'ON' : 'OFF'}`);
      // A feedback-only station does not drive the layout: its track output says nothing.
      if (config.role.includes('drive')) this.trackPower$.next(on);
    });
    client.on('occupancy', (update: OccupancyUpdate) => {
      if (config.role.includes('feedback')) this.occupancy$.next({ centralId: config.id, update });
    });
    client.on('engineInfo', (info: { address: number; speed: number }) => {
      if (config.role.includes('drive')) this.engineInfo$.next(info);
    });
    this.clients.set(config.id, client);
  }

  private initDemoClient(config: Pick<CentralConfig, 'id' | 'name' | 'type' | 'role'>): void {
    this.statuses.set(config.id, { id: config.id, name: config.name, type: config.type, role: config.role, status: 'connecting' });
    const client = new DemoCentralClient(config.id);
    client.on('status', (s: CentralStatus) => {
      this.logger.log(`[${config.name}] ${s}`);
      this.setStatus(config.id, s);
    });
    this.clients.set(config.id, client);
  }

  private setStatus(id: string, status: CentralConnectionStatus['status']): void {
    const entry = this.statuses.get(id);
    if (!entry || entry.status === status) return;
    entry.status = status;
    // A Z21 forgets its subscriptions when it restarts: a drive station back gets them all again.
    const client = this.clients.get(id);
    if (status === 'connected' && client && entry.role.includes('drive')) this.subscribeLocos(id, client, this.watched);
    this.statusChange$.next(this.getAll());
  }
}
