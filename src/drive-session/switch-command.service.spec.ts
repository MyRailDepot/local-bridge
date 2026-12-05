import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { HttpException } from '@nestjs/common';
import { DriveSessionService } from './drive-session.service.ts';
import { SwitchCommandService } from './switch-command.service.ts';
import type { CentralManagerService } from '../central/central-manager.service.ts';
import type { SessionAccessory } from '../protocol/train.types.ts';
import type { SessionSwitch } from '../protocol/switch.types.ts';

const acc = (id: string, dccAddress: number, extra: Partial<SessionAccessory> = {}): SessionAccessory =>
  ({ id, dccAddress, controlModel: 'binary', position: null, aspectId: null, momentary: true, type: 'turnout', ...extra });
const req = (accessoryId: string, position: 'straight' | 'deviated') => ({ accessoryId, position });
const tjd: SessionSwitch = {
  id: '5,5',
  routes: [
    { requires: [req('s0', 'straight'), req('s1', 'straight')] }, { requires: [req('s0', 'straight'), req('s1', 'deviated')] },
    { requires: [req('s0', 'deviated'), req('s1', 'straight')] }, { requires: [req('s0', 'deviated'), req('s1', 'deviated')] },
  ],
};
const lonely: SessionSwitch = { id: '9,9', routes: [{ requires: [req('gone', 'straight')] }, { requires: [req('gone', 'deviated')] }] };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

function setup(accessories: SessionAccessory[] = [acc('s0', 10), acc('s1', 11)]) {
  const outputs: Array<[number, boolean, boolean]> = [];
  const central = { up: true };
  const manager = {
    setAccessoryOutput: (a: number, on: boolean, m: boolean) => { outputs.push([a, on, m]); },
    hasCentralFor: () => central.up,
  } as unknown as CentralManagerService;
  const session = new DriveSessionService();
  session.setAccessories(accessories);
  session.setSwitches([tjd, lonely]);
  const service = new SwitchCommandService(session, manager);
  const sleeps: number[] = [];
  const gates: Array<ReturnType<typeof deferred>> = [];
  service.sleep = (ms: number) => { sleeps.push(ms); const d = deferred(); gates.push(d); return d.promise; };
  return { service, session, outputs, central, sleeps, gates };
}

const flush = () => new Promise<void>((r) => setImmediate(r));

async function rejectsWith(p: Promise<unknown> | (() => unknown), status: number, code: string) {
  const run = typeof p === 'function' ? Promise.resolve().then(p) : p;
  await assert.rejects(run, (err: unknown) =>
    err instanceof HttpException && err.getStatus() === status && (err.getResponse() as { code?: string }).code === code);
}

test('next on a double slip moves only the accessory that changes, and the switch follows', async () => {
  const { service, session, outputs } = setup([acc('s0', 10, { position: 'inactive' }), acc('s1', 11, { position: 'inactive' })]);
  await service.next('5,5');
  assert.deepEqual(outputs, [[11, true, true]]);
  assert.deepEqual(session.getSession().switches?.find((s) => s.id === '5,5'), { id: '5,5', state: 'open', route: 1 });
});

test('next from unknown sends both commands 500 ms apart; a second order meanwhile is refused', async () => {
  const { service, outputs, sleeps, gates } = setup();
  const first = service.next('5,5');
  await flush();
  assert.deepEqual(outputs, [[10, false, true]]);
  await rejectsWith(service.next('5,5'), 409, 'SWITCH_BUSY');
  gates[0]!.resolve();
  await first;
  assert.deepEqual(sleeps, [500]);
  assert.deepEqual(outputs, [[10, false, true], [11, false, true]]);
});

test('next refuses an unknown switch, an accessory the session lacks, and no central', async () => {
  const { service, outputs, central } = setup();
  await rejectsWith(service.next('0,0'), 404, 'UNKNOWN_SWITCH');
  await rejectsWith(service.next('9,9'), 409, 'UNKNOWN_ACCESSORY');
  central.up = false;
  await rejectsWith(service.next('5,5'), 503, 'NO_CENTRAL');
  assert.deepEqual(outputs, []);
});

test('the initialisation sets every turnout straight, 500 ms apart, and reports its progress', async () => {
  const { service, session, outputs, sleeps, gates } = setup([acc('t1', 1), acc('t2', 2, { deviatedPosition: 'inactive' }), acc('sig', 3, { type: 'signal' })]);
  service.initialise();
  await flush();
  assert.deepEqual(session.getSession().turnoutInit, { running: true, done: 1, total: 2 });
  await rejectsWith(() => service.initialise(), 409, 'INIT_RUNNING');
  gates[0]!.resolve();
  await flush();
  assert.deepEqual(session.getSession().turnoutInit, { running: false, done: 2, total: 2 });
  assert.deepEqual(outputs, [[1, false, true], [2, true, true]]);
  assert.deepEqual(sleeps, [500]);
});

test('stop: nothing more is sent', async () => {
  const { service, session, outputs, gates } = setup([acc('t1', 1), acc('t2', 2)]);
  service.initialise();
  await flush();
  service.stop();
  gates[0]!.resolve();
  await flush();
  assert.deepEqual(outputs, [[1, false, true]]);
  assert.deepEqual(session.getSession().turnoutInit, { running: false, done: 1, total: 2 });
  service.initialise();
  await flush();
  assert.equal(outputs.length, 2, 'a new initialisation can start once stopped');
});

test('a central lost on the way stops the initialisation as failed', async () => {
  const { service, session, outputs, central, gates } = setup([acc('t1', 1), acc('t2', 2)]);
  service.initialise();
  await flush();
  central.up = false;
  gates[0]!.resolve();
  await flush();
  assert.deepEqual(outputs, [[1, false, true]]);
  assert.deepEqual(session.getSession().turnoutInit, { running: false, done: 1, total: 2, failed: true });
});

test('no central at all: the initialisation is refused', async () => {
  const { service, central } = setup([acc('t1', 1)]);
  central.up = false;
  await rejectsWith(() => service.initialise(), 503, 'NO_CENTRAL');
});
