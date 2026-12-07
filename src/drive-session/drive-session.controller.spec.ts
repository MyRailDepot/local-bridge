import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { HttpException } from '@nestjs/common';
import { DriveSessionController } from './drive-session.controller.ts';
import { DriveSessionService } from './drive-session.service.ts';
import { CentralCommandError } from '../central/central.types.ts';
import type { CentralCommandErrorCode } from '../central/central.types.ts';
import type { CentralManagerService } from '../central/central-manager.service.ts';
import type { SensorSessionService } from '../sensor-session/sensor-session.service.ts';
import type { SwitchCommandService } from './switch-command.service.ts';
import type { TrainTrackingService } from '../train-tracking/train-tracking.service.ts';

function setup(failure?: CentralCommandErrorCode) {
  const sent: string[] = [];
  const speeds: Array<[number, number, boolean, number | undefined]> = [];
  const answer = (name: string) => {
    sent.push(name);
    return failure ? Promise.reject(new CentralCommandError(failure, failure)) : Promise.resolve();
  };
  const manager = {
    setLocoSpeed:     (address: number, speed: number, forward: boolean, steps?: number) => { speeds.push([address, speed, forward, steps]); return answer('speed'); },
    setLocoFunction:  () => answer('function'),
    setTrackPower:    () => answer('power'),
    emergencyStopAll: () => answer('estop'),
  } as unknown as CentralManagerService;
  const session = new DriveSessionService();
  const calls: string[] = [];
  const switches = {
    next: (id: string) => { calls.push(`next:${id}`); return Promise.resolve(); },
    initialise: () => { calls.push('initialise'); },
    stop: () => { calls.push('stop'); },
  } as unknown as SwitchCommandService;
  const tracking = {
    place: (trainId: string, blockId: string) => { calls.push(`place:${trainId}:${blockId}`); },
    unplace: (trainId: string) => { calls.push(`unplace:${trainId}`); },
  } as unknown as TrainTrackingService;
  const controller = new DriveSessionController(session, manager, {} as SensorSessionService, switches, tracking);
  const train = session.addTrain('rs1', 3);
  return { controller, session, train, sent, calls, speeds };
}

async function rejectsWithStatus(p: Promise<unknown>, status: number, code: string) {
  await assert.rejects(p, (err: unknown) => {
    if (!(err instanceof HttpException)) return false;
    const body = err.getResponse() as { code?: string };
    return err.getStatus() === status && body.code === code;
  });
}

test('e-stop answers stopped once a station confirmed it', async () => {
  const { controller, train, sent } = setup();
  assert.deepEqual(await controller.estop(train.id), { stopped: true });
  assert.deepEqual(sent, ['estop']);
});

for (const [code, status] of [['NO_CENTRAL', 503], ['CENTRAL_SEND_FAILED', 502], ['ESTOP_UNCONFIRMED', 504]] as const) {
  test(`e-stop answers ${status} on ${code} and still sets every train to 0`, async () => {
    const { controller, session, train } = setup(code);
    session.setSpeed(train.id, 12, 'forward');
    await rejectsWithStatus(controller.estop(train.id), status, code);
    assert.equal(session.getSession().trains[0]!.speedStep, 0);
  });
}

test('speed: session updated after a successful send', async () => {
  const { controller, session, train } = setup();
  assert.deepEqual(await controller.setSpeed(train.id, { speedStep: 10, direction: 'forward' }), { speedStep: 10, direction: 'forward' });
  assert.equal(session.getSession().trains[0]!.speedStep, 10);
});

test('speed: 503 and session unchanged with no station', async () => {
  const { controller, session, train } = setup('NO_CENTRAL');
  await rejectsWithStatus(controller.setSpeed(train.id, { speedStep: 10, direction: 'forward' }), 503, 'NO_CENTRAL');
  assert.equal(session.getSession().trains[0]!.speedStep, 0);
});

test('speed: 502 and session unchanged when every send fails', async () => {
  const { controller, session, train } = setup('CENTRAL_SEND_FAILED');
  await rejectsWithStatus(controller.setSpeed(train.id, { speedStep: 10, direction: 'forward' }), 502, 'CENTRAL_SEND_FAILED');
  assert.equal(session.getSession().trains[0]!.speedStep, 0);
});

test('function: session updated only after a successful send', async () => {
  const ok = setup();
  assert.deepEqual(await ok.controller.setFunction(ok.train.id, '1', { active: true }), { fn: 1, active: true });
  const failed = setup('NO_CENTRAL');
  const before = JSON.stringify(failed.session.getSession().trains[0]);
  await rejectsWithStatus(failed.controller.setFunction(failed.train.id, '1', { active: true }), 503, 'NO_CENTRAL');
  assert.equal(JSON.stringify(failed.session.getSession().trains[0]), before);
});

test('track power: 503 / 502 and session unchanged on failure', async () => {
  const ok = setup();
  assert.deepEqual(await ok.controller.setTrackPower({ on: true }), { trackPower: true });
  assert.equal(ok.session.getSession().trackPower, true);
  for (const [code, status] of [['NO_CENTRAL', 503], ['CENTRAL_SEND_FAILED', 502]] as const) {
    const failed = setup(code);
    await rejectsWithStatus(failed.controller.setTrackPower({ on: true }), status, code);
    assert.equal(failed.session.getSession().trackPower, false);
  }
});

test('e-stop with a train id no longer in the session still stops everything', async () => {
  const { controller, session, train, sent } = setup();
  session.setSpeed(train.id, 9, 'forward');
  assert.deepEqual(await controller.estop('released-train-id'), { stopped: true });
  assert.deepEqual(sent, ['estop']);
  assert.equal(session.getSession().trains[0]!.speedStep, 0);
});

test('the switch list must be an array, and is stored in the session', () => {
  const { controller, session } = setup();
  assert.throws(() => controller.pushSwitches({ switches: 'x' as never }), (e: unknown) => e instanceof HttpException && e.getStatus() === 400);
  controller.pushSwitches({ switches: [{ id: '1,1', routes: [] }] });
  assert.equal(session.getSwitch('1,1')?.id, '1,1');
});

test('the switch orders go to the command service and answer with a JSON body', async () => {
  const { controller, calls } = setup();
  assert.deepEqual(await controller.nextSwitchRoute('2,0'), { switch: null });
  assert.deepEqual(controller.initialiseTurnouts(), { turnoutInit: null });
  assert.deepEqual(controller.stopTurnoutInit(), { turnoutInit: null });
  assert.deepEqual(calls, ['next:2,0', 'initialise', 'stop']);
});

test('ending the session stops a running initialisation', () => {
  const { controller, calls } = setup();
  controller.endSession();
  assert.deepEqual(calls, ['stop']);
});

// ── Train positions on the TCO ──────────────────────────────────────────────

test('PUT position places the train on the block', () => {
  const { controller, train, calls } = setup();
  assert.deepEqual(controller.placeTrain(train.id, { blockId: 'b1' }), { trainId: train.id, blockId: 'b1' });
  assert.deepEqual(calls, [`place:${train.id}:b1`]);
});

test('PUT position without a block id is a 400', () => {
  const { controller, train } = setup();
  assert.throws(() => controller.placeTrain(train.id, {} as { blockId: string }), (err: unknown) => err instanceof HttpException && err.getStatus() === 400);
});

test('DELETE position takes the train off the TCO', () => {
  const { controller, train, calls } = setup();
  controller.unplaceTrain(train.id);
  assert.deepEqual(calls, [`unplace:${train.id}`]);
});

test('setSpeed sends a DCC speed step, scaled to the loco\'s speed steps', async () => {
  const { controller, session, train, speeds } = setup();
  const t28 = session.addTrain('rs2', 4, 28);
  await controller.setSpeed(train.id, { speedStep: 28, direction: 'forward' });
  await controller.setSpeed(train.id, { speedStep: 1, direction: 'forward' });
  await controller.setSpeed(t28.id, { speedStep: 1, direction: 'forward' });
  await controller.setSpeed(t28.id, { speedStep: 28, direction: 'forward' });
  assert.deepEqual(speeds, [[3, 126, true, 128], [3, 5, true, 128], [4, 1, true, 28], [4, 28, true, 28]]);
});
