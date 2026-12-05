// The track diagram's live orders (spec 2026-12-05-tco-track-diagram-design.md, lot 2): « next
// route » on a switch piece and « set all turnouts straight ». The bridge runs them so every
// client sees the same switches and the same progress, whoever gave the order.
import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { CentralManagerService } from '../central/central-manager.service';
import { DriveSessionService } from './drive-session.service';
import { nextRouteCommands, straightCommands, type OutputCommand } from './switch-logic';

/** Between two commands: the motors must not draw too much current at once. */
export const COMMAND_GAP_MS = 500;

function refuse(status: HttpStatus, code: string, message: string): HttpException {
  return new HttpException({ statusCode: status, code, message }, status);
}

@Injectable()
export class SwitchCommandService {
  /** Replaced in tests. */
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  private readonly busy = new Set<string>();
  private run: { stopped: boolean } | null = null;

  constructor(
    private readonly session: DriveSessionService,
    private readonly centralManager: CentralManagerService,
  ) {}

  async next(switchId: string): Promise<void> {
    const sw = this.session.getSwitch(switchId);
    if (!sw) throw refuse(HttpStatus.NOT_FOUND, 'UNKNOWN_SWITCH', `Switch ${switchId} is not in the session`);
    if (this.busy.has(switchId)) throw refuse(HttpStatus.CONFLICT, 'SWITCH_BUSY', `Switch ${switchId} is still moving`);
    const commands = nextRouteCommands(sw, this.accessories());
    if (commands === 'unknown-accessory') {
      throw refuse(HttpStatus.CONFLICT, 'UNKNOWN_ACCESSORY', `Switch ${switchId} uses an accessory the session does not know`);
    }
    this.requireCentral();
    this.busy.add(switchId);
    try {
      for (const [index, command] of commands.entries()) {
        if (index > 0) await this.sleep(COMMAND_GAP_MS);
        this.send(command);
      }
    } finally {
      this.busy.delete(switchId);
    }
  }

  initialise(): void {
    if (this.run) throw refuse(HttpStatus.CONFLICT, 'INIT_RUNNING', 'The turnout initialisation is already running');
    this.requireCentral();
    const commands = straightCommands(this.session.getSession().accessories ?? []);
    const run = { stopped: false };
    this.run = run;
    void this.loop(commands, run);
  }

  stop(): void {
    if (!this.run) return;
    this.run.stopped = true;
    this.run = null;
    const state = this.session.getSession().turnoutInit;
    if (state) this.session.setTurnoutInit({ ...state, running: false });
  }

  private async loop(commands: OutputCommand[], run: { stopped: boolean }): Promise<void> {
    const total = commands.length;
    let done = 0;
    this.session.setTurnoutInit({ running: total > 0, done, total });
    for (const [index, command] of commands.entries()) {
      if (index > 0) await this.sleep(COMMAND_GAP_MS);
      if (run.stopped) return;
      if (!this.centralManager.hasCentralFor('accessories')) {
        this.finish(run, { running: false, done, total, failed: true });
        return;
      }
      this.send(command);
      done += 1;
      this.session.setTurnoutInit({ running: done < total, done, total });
    }
    this.finish(run, { running: false, done, total });
  }

  private finish(run: { stopped: boolean }, state: { running: boolean; done: number; total: number; failed?: boolean }): void {
    if (this.run === run) this.run = null;
    this.session.setTurnoutInit(state);
  }

  private send(command: OutputCommand): void {
    const updated = this.session.setAccessoryState(command.accessoryId, { position: command.position });
    this.centralManager.setAccessoryOutput(updated.dccAddress, command.position === 'active', updated.momentary ?? false);
  }

  private requireCentral(): void {
    if (!this.centralManager.hasCentralFor('accessories')) {
      throw refuse(HttpStatus.SERVICE_UNAVAILABLE, 'NO_CENTRAL', 'No central takes accessory commands');
    }
  }

  private accessories() {
    return new Map((this.session.getSession().accessories ?? []).map((a) => [a.id, a] as const));
  }
}
