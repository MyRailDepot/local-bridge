import {
  BadRequestException, Body, Controller, Delete, HttpCode, HttpException, HttpStatus,
  NotFoundException, Param, Patch, Post, Put, UseGuards,
} from '@nestjs/common';
import type { Block } from '../protocol/block.types';
import type { Sensor } from '../protocol/sensor.types';
import type { SessionAccessory, Train } from '../protocol/train.types';
import type { SessionSwitch } from '../protocol/switch.types';
import { PermissionGuard } from '../auth/permission.guard';
import { RequirePermission } from '../auth/require-permission.decorator';
import { CentralManagerService } from '../central/central-manager.service';
import { CentralCommandError } from '../central/central.types';
import type { CentralCommandErrorCode } from '../central/central.types';
import { DriveSessionService } from './drive-session.service';
import { SensorSessionService } from '../sensor-session/sensor-session.service';
import { SwitchCommandService } from './switch-command.service';
import { TrainTrackingService } from '../train-tracking/train-tracking.service';

class SetInfraDto        { infraId!: string; }
class AddTrainDto        { rsId!: string; dccAddress!: number; speedSteps?: 14 | 28 | 128; }
class AddLocoDto         { rsId!: string; dccAddress!: number; speedSteps?: 14 | 28 | 128; }
class SetSpeedDto        { speedStep!: number; direction!: string; }
class SetFunctionDto     { active!: boolean; }
class SetTrackPowerDto   { on!: boolean; }
class PushAccessoriesDto { accessories!: SessionAccessory[]; }
class PushSensorsDto    { sensors!: Sensor[]; blocks!: Block[]; }
class PushSwitchesDto   { switches!: SessionSwitch[]; }
class PlaceTrainDto     { blockId!: string; }
class SetAccessoryStateDto {
  position?: 'active' | 'inactive';
  aspectId?: string;
  aspectValue?: number; // required when aspectId is provided; 0–31
}

const COMMAND_ERROR_STATUS: Record<CentralCommandErrorCode, HttpStatus> = {
  NO_CENTRAL:          HttpStatus.SERVICE_UNAVAILABLE, // 503
  CENTRAL_SEND_FAILED: HttpStatus.BAD_GATEWAY,         // 502
  ESTOP_UNCONFIRMED:   HttpStatus.GATEWAY_TIMEOUT,     // 504
};

/** Runs a drive command and turns a CentralCommandError into the matching HTTP error. */
async function commandOrHttpError(command: Promise<unknown>): Promise<void> {
  try {
    await command;
  } catch (err) {
    if (err instanceof CentralCommandError) {
      const status = COMMAND_ERROR_STATUS[err.code];
      throw new HttpException({ statusCode: status, code: err.code, message: err.message }, status);
    }
    throw err;
  }
}

@Controller('session')
export class DriveSessionController {
  constructor(
    private readonly session: DriveSessionService,
    private readonly centralManager: CentralManagerService,
    private readonly sensorSession: SensorSessionService,
    private readonly switchCommands: SwitchCommandService,
    private readonly tracking: TrainTrackingService,
  ) {}

  private dccSpeed(speedStep: number, speedSteps: 14 | 28 | 128 = 128): { speed: number; engineSpeedSteps: number } {
    if (speedStep === 0) return { speed: 0, engineSpeedSteps: speedSteps };
    if (speedSteps === 14) return { speed: Math.min(speedStep, 14), engineSpeedSteps: 14 };
    if (speedSteps === 28) return { speed: Math.min(speedStep, 28), engineSpeedSteps: 28 };
    // 128-step: map the cab's 1-28 onto DCC steps 1-126 (the station client codes them)
    return { speed: Math.round((speedStep / 28) * 126), engineSpeedSteps: 128 };
  }

  private stopTrains(trains: Train[]): void {
    for (const train of trains) {
      for (const loco of (train.locos ?? [])) {
        const { engineSpeedSteps } = this.dccSpeed(0, loco.speedSteps ?? 128);
        // Best effort: release paths do not report station failures (already logged).
        this.centralManager.setLocoSpeed(loco.dccAddress, 0, true, engineSpeedSteps).catch(() => {});
      }
    }
  }

  // ── Train creation ───────────────────────────────────────────────────────

  @Post('trains')
  @UseGuards(PermissionGuard)
  @RequirePermission('dcc:drive')
  @HttpCode(201)
  addTrain(@Body() body: AddTrainDto) {
    const addr = Number(body.dccAddress);
    if (!body.rsId || typeof body.rsId !== 'string' ||
        !Number.isInteger(addr) || addr < 1 || addr > 10239) {
      throw new BadRequestException('rsId must be a non-empty string; dccAddress must be an integer 1–10239');
    }
    const ss = [14, 28, 128].includes(Number(body.speedSteps)) ? Number(body.speedSteps) as 14 | 28 | 128 : undefined;
    const train = this.session.addTrain(body.rsId, addr, ss);
    return { train };
  }

  // ── Speed control ────────────────────────────────────────────────────────

  @Patch('trains/:id')
  @UseGuards(PermissionGuard)
  @RequirePermission('dcc:drive')
  async setSpeed(@Param('id') id: string, @Body() body: SetSpeedDto) {
    const step = Number(body.speedStep);
    if (!Number.isInteger(step) || step < 0 || step > 28) {
      throw new BadRequestException('speedStep must be an integer 0–28');
    }
    const validDirections = ['forward', 'reverse', 'neutral'];
    if (!validDirections.includes(body.direction)) {
      throw new BadRequestException('direction must be "forward", "reverse", or "neutral"');
    }
    const direction = body.direction as 'forward' | 'reverse' | 'neutral';
    const actualStep = direction === 'neutral' ? 0 : step;

    const train = this.session.getSession().trains.find(t => t.id === id);
    if (!train) throw new NotFoundException();

    // DCC hardware only knows forward/reverse + speed; neutral = speed 0, keep last direction
    const dccForward = direction === 'neutral' ? train.direction !== 'reverse' : direction === 'forward';

    // The session changes only once a station took the command, so it reflects the track.
    await commandOrHttpError(Promise.all(train.locos.map(loco => {
      const { speed, engineSpeedSteps } = this.dccSpeed(actualStep, loco.speedSteps ?? 128);
      return this.centralManager.setLocoSpeed(loco.dccAddress, speed, dccForward, engineSpeedSteps);
    })));
    this.session.setSpeed(id, actualStep, direction);
    return { speedStep: actualStep, direction };
  }

  // ── Function toggle ──────────────────────────────────────────────────────

  @Put('trains/:id/functions/:fn')
  @UseGuards(PermissionGuard)
  @RequirePermission('dcc:drive')
  async setFunction(
    @Param('id') id: string,
    @Param('fn') fnParam: string,
    @Body() body: SetFunctionDto,
  ) {
    const fn = Number(fnParam);
    if (!Number.isInteger(fn) || fn < 0 || fn > 28) {
      throw new BadRequestException('fn must be an integer 0–28');
    }
    const train = this.session.getSession().trains.find(t => t.id === id);
    if (!train) throw new NotFoundException();

    const active = Boolean(body.active);
    await commandOrHttpError(Promise.all(
      train.locos.map(loco => this.centralManager.setLocoFunction(loco.dccAddress, fn, active)),
    ));
    this.session.setFunction(id, fn, active);
    return { fn, active };
  }

  // ── Emergency stop ───────────────────────────────────────────────────────

  @Post('trains/:id/estop')
  @UseGuards(PermissionGuard)
  @RequirePermission('dcc:drive')
  @HttpCode(200)
  async estop(@Param('id') _id: string) {
    // The stop is global: it never depends on the train in the URL. A cab whose train was just
    // released (or a stale id) must still reach the command station, not get a 404.
    const { trains } = this.session.getSession();

    // Reset all trains to speed 0 in session first (triggers WS broadcast): on a failure the
    // cab shows 0 and its e-stop failure message, never a running speed.
    for (const t of trains) {
      this.session.setSpeed(t.id, 0, t.direction ?? 'forward');
    }

    // Global Z21 emergency stop, answered only once a station confirmed it
    // (503 no station, 502 send failed, 504 not confirmed: the cab retries).
    await commandOrHttpError(this.centralManager.emergencyStopAll());

    return { stopped: true };
  }

  // ── Track power ──────────────────────────────────────────────────────────

  @Post('track-power')
  @UseGuards(PermissionGuard)
  @RequirePermission('dcc:drive')
  @HttpCode(200)
  async setTrackPower(@Body() body: SetTrackPowerDto) {
    const on = Boolean(body.on);
    await commandOrHttpError(this.centralManager.setTrackPower(on));
    this.session.setTrackPower(on);
    return { trackPower: on };
  }

  // ── UM — add loco ────────────────────────────────────────────────────────

  @Post('trains/:id/locos')
  @UseGuards(PermissionGuard)
  @RequirePermission('dcc:drive')
  @HttpCode(201)
  addLoco(@Param('id') id: string, @Body() body: AddLocoDto) {
    const addr = Number(body.dccAddress);
    if (!body.rsId || typeof body.rsId !== 'string' ||
        !Number.isInteger(addr) || addr < 1 || addr > 10239) {
      throw new BadRequestException('rsId must be a non-empty string; dccAddress must be an integer 1–10239');
    }
    const train = this.session.getSession().trains.find(t => t.id === id);
    if (!train) throw new NotFoundException();

    const ss      = [14, 28, 128].includes(Number(body.speedSteps)) ? Number(body.speedSteps) as 14 | 28 | 128 : undefined;
    const updated = this.session.addLoco(id, body.rsId, addr, ss);
    // Bring new loco to same speed/direction as the train
    const step = train.speedStep ?? 0;
    const dccFwd = train.direction !== 'reverse';
    if (step > 0) {
      const { speed, engineSpeedSteps } = this.dccSpeed(step, ss ?? 128);
      // Best effort: the loco is added either way; a failure is logged per station.
      this.centralManager.setLocoSpeed(addr, speed, dccFwd, engineSpeedSteps).catch(() => {});
    }
    return { train: updated };
  }

  // ── Accessories ──────────────────────────────────────────────────────────

  @Put('sensors')
  @UseGuards(PermissionGuard)
  @RequirePermission('dcc:drive')
  pushSensors(@Body() body: PushSensorsDto) {
    if (!Array.isArray(body.sensors) || !Array.isArray(body.blocks)) {
      throw new BadRequestException('sensors and blocks must be arrays');
    }
    this.sensorSession.setLayout(body.sensors, body.blocks);
    // Poll each station's feedback buses so the sensors get their current state now, rather
    // than staying unknown until the next train movement triggers an occupancy event.
    this.centralManager.executePollPlans(this.sensorSession.getPollPlans());
    return { sensors: body.sensors.length, blocks: body.blocks.length };
  }

  @Put('accessories')
  @UseGuards(PermissionGuard)
  @RequirePermission('dcc:drive')
  pushAccessories(@Body() body: PushAccessoriesDto) {
    if (!Array.isArray(body.accessories)) {
      throw new BadRequestException('accessories must be an array');
    }
    this.session.setAccessories(body.accessories);
    return { accessories: this.session.getSession().accessories ?? [] };
  }

  @Put('accessories/:id')
  @UseGuards(PermissionGuard)
  @RequirePermission('dcc:drive')
  setAccessoryState(@Param('id') id: string, @Body() body: SetAccessoryStateDto) {
    const hasPosition  = body.position  !== undefined;
    const hasAspectId  = body.aspectId  !== undefined;
    const hasAspectVal = body.aspectValue !== undefined;

    if (hasPosition === hasAspectId) {
      throw new BadRequestException('Exactly one of position or aspectId must be provided');
    }
    if (hasPosition && body.position !== 'active' && body.position !== 'inactive') {
      throw new BadRequestException('position must be "active" or "inactive"');
    }
    if (hasAspectId && !hasAspectVal) {
      throw new BadRequestException('aspectValue (0–31) is required when aspectId is provided');
    }
    if (hasAspectVal) {
      const v = Number(body.aspectValue);
      if (!Number.isInteger(v) || v < 0 || v > 255) {
        throw new BadRequestException('aspectValue must be an integer 0–255');
      }
    }

    let updated: SessionAccessory;
    try {
      updated = this.session.setAccessoryState(id, {
        position:  hasPosition ? body.position : undefined,
        aspectId:  hasAspectId ? body.aspectId : undefined,
      });
    } catch (e) {
      if (e instanceof Error) {
        if (e.message.includes('not found')) throw new NotFoundException(e.message);
        if (e.message.includes('controlModel')) throw new BadRequestException(e.message);
      }
      throw e;
    }

    if (hasPosition) {
      this.centralManager.setAccessoryOutput(updated.dccAddress, body.position === 'active', updated.momentary ?? false);
    } else {
      this.centralManager.setExtendedAccessory(updated.dccAddress, Number(body.aspectValue));
    }

    return updated;
  }

  // ── Track diagram switches ───────────────────────────────────────────────

  @Put('switches')
  @UseGuards(PermissionGuard)
  @RequirePermission('dcc:drive')
  pushSwitches(@Body() body: PushSwitchesDto) {
    if (!Array.isArray(body.switches)) {
      throw new BadRequestException('switches must be an array');
    }
    this.session.setSwitches(body.switches);
    return { switches: this.session.getSession().switches ?? [] };
  }

  @Post('switches/:id/next')
  @HttpCode(HttpStatus.OK)
  @UseGuards(PermissionGuard)
  @RequirePermission('dcc:drive')
  async nextSwitchRoute(@Param('id') id: string) {
    await this.switchCommands.next(id);
    return { switch: this.session.getSession().switches?.find(s => s.id === id) ?? null };
  }

  // Answers carry a JSON body: the app's client always reads one.
  @Post('turnouts/initialise')
  @HttpCode(HttpStatus.ACCEPTED)
  @UseGuards(PermissionGuard)
  @RequirePermission('dcc:drive')
  initialiseTurnouts() {
    this.switchCommands.initialise();
    return { turnoutInit: this.session.getSession().turnoutInit ?? null };
  }

  @Delete('turnouts/initialise')
  @UseGuards(PermissionGuard)
  @RequirePermission('dcc:drive')
  stopTurnoutInit() {
    this.switchCommands.stop();
    return { turnoutInit: this.session.getSession().turnoutInit ?? null };
  }

  // ── Infrastructure ───────────────────────────────────────────────────────

  @Post('infra')
  @UseGuards(PermissionGuard)
  @RequirePermission('infra:manage')
  setInfra(@Body() body: SetInfraDto) {
    this.session.setInfra(body.infraId);
    return { infraId: body.infraId };
  }

  // ── Release ──────────────────────────────────────────────────────────────

  @Delete()
  @UseGuards(PermissionGuard)
  @RequirePermission('infra:manage')
  endSession() {
    this.stopTrains(this.session.getSession().trains);
    this.switchCommands.stop();
    this.session.endSession();
    return { ended: true };
  }

  @Delete('trains')
  @UseGuards(PermissionGuard)
  @RequirePermission('dcc:drive')
  releaseAllTrains() {
    const { trains } = this.session.getSession();
    this.stopTrains(trains);
    this.session.releaseAll();
    return { released: trains.length };
  }

  @Delete('trains/:id')
  @UseGuards(PermissionGuard)
  @RequirePermission('dcc:drive')
  releaseOneTrain(@Param('id') id: string) {
    const train = this.session.getSession().trains.find(t => t.id === id);
    if (!train) throw new NotFoundException();
    this.stopTrains([train]);
    this.session.removeTrain(id);
    return { released: 1 };
  }

  // ── Train positions on the TCO (train tracking) ──────────────────────────

  /** Places a train on an occupied block, or moves it there. 404 unknown, 409 block not occupied. */
  @Put('trains/:id/position')
  @UseGuards(PermissionGuard)
  @RequirePermission('dcc:drive')
  placeTrain(@Param('id') id: string, @Body() body: PlaceTrainDto) {
    if (!body || typeof body.blockId !== 'string' || body.blockId === '') {
      throw new BadRequestException('blockId must be a non-empty string');
    }
    this.tracking.place(id, body.blockId);
    return { trainId: id, blockId: body.blockId };
  }

  /** Takes a train off the TCO; it stays in the session. */
  @Delete('trains/:id/position')
  @UseGuards(PermissionGuard)
  @RequirePermission('dcc:drive')
  @HttpCode(204)
  unplaceTrain(@Param('id') id: string): void {
    this.tracking.unplace(id);
  }
}
