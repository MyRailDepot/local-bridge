import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { CentralManagerService } from './central-manager.service.ts';
import { ALL_CENTRAL_ROLES, CentralCommandError, EstopUnconfirmedError, parseCentralRoles } from './central.types.ts';
import type { CentralRole, CentralStatus } from './central.types.ts';

type Outcome = 'ok' | 'fail' | 'unconfirmed';

function fakeClient(status: CentralStatus, outcome: Outcome) {
  const calls: string[] = [];
  const run = (name: string) => {
    calls.push(name);
    if (outcome === 'ok') return Promise.resolve();
    if (outcome === 'unconfirmed') return Promise.reject(new EstopUnconfirmedError('silent'));
    return Promise.reject(new Error('send failed'));
  };
  return {
    calls,
    status,
    setLocoSpeed:    () => run('speed'),
    setLocoFunction: () => run('function'),
    setTrackPower:   () => run('power'),
    emergencyStop:   () => run('estop'),
    setAccessory:    () => { calls.push('accessory'); },
    setExtAccessory: () => { calls.push('extAccessory'); },
    pollRmbusGroup:  (group: number) => { calls.push(`poll-rbus-${group}`); },
    pollLoconetDetectors: () => { calls.push('poll-loconet'); },
    pollCanDetectors:     () => { calls.push('poll-can'); },
    subscribeLoco:        (address: number) => { calls.push(`subscribe-${address}`); return Promise.resolve(); },
  };
}

type FakeClient = Pick<ReturnType<typeof fakeClient>, 'status'> & Partial<ReturnType<typeof fakeClient>>;

/** Each client gets the given roles (every role by default). */
function managerWith(...clients: (FakeClient | [FakeClient, CentralRole[]])[]) {
  const manager = new CentralManagerService();
  const internals = manager as unknown as { clients: Map<string, unknown>; statuses: Map<string, unknown> };
  clients.forEach((entry, i) => {
    const [client, role] = Array.isArray(entry) ? entry : [entry, [...ALL_CENTRAL_ROLES]];
    internals.clients.set(`c${i}`, client);
    internals.statuses.set(`c${i}`, { id: `c${i}`, name: `c${i}`, type: 'z21', role, status: client.status });
  });
  return manager;
}

async function rejectsWith(p: Promise<unknown>, code: string) {
  await assert.rejects(p, (err: unknown) => err instanceof CentralCommandError && err.code === code);
}

test('e-stop resolves when the connected station confirms', async () => {
  const z21 = fakeClient('connected', 'ok');
  await managerWith(z21).emergencyStopAll();
  assert.deepEqual(z21.calls, ['estop']);
});

test('every command rejects with NO_CENTRAL when no station is connected', async () => {
  const offline = fakeClient('disconnected', 'ok');
  const manager = managerWith(offline);
  await rejectsWith(manager.emergencyStopAll(), 'NO_CENTRAL');
  await rejectsWith(manager.setLocoSpeed(3, 10, true), 'NO_CENTRAL');
  await rejectsWith(manager.setLocoFunction(3, 0, true), 'NO_CENTRAL');
  await rejectsWith(manager.setTrackPower(true), 'NO_CENTRAL');
  assert.deepEqual(offline.calls, [], 'a disconnected station is never sent anything');
});

test('NO_CENTRAL with no station configured at all', async () => {
  await rejectsWith(managerWith().emergencyStopAll(), 'NO_CENTRAL');
});

test('CENTRAL_SEND_FAILED when sending fails on every station', async () => {
  const manager = managerWith(fakeClient('connected', 'fail'), fakeClient('connected', 'fail'));
  await rejectsWith(manager.emergencyStopAll(), 'CENTRAL_SEND_FAILED');
  await rejectsWith(manager.setLocoSpeed(3, 10, true), 'CENTRAL_SEND_FAILED');
  await rejectsWith(manager.setLocoFunction(3, 1, true), 'CENTRAL_SEND_FAILED');
  await rejectsWith(manager.setTrackPower(false), 'CENTRAL_SEND_FAILED');
});

test('ESTOP_UNCONFIRMED when the e-stop was sent but no station confirmed it', async () => {
  await rejectsWith(managerWith(fakeClient('connected', 'unconfirmed')).emergencyStopAll(), 'ESTOP_UNCONFIRMED');
});

test('a mix of send failure and missing confirmation is reported as a send failure', async () => {
  const manager = managerWith(fakeClient('connected', 'unconfirmed'), fakeClient('connected', 'fail'));
  await rejectsWith(manager.emergencyStopAll(), 'CENTRAL_SEND_FAILED');
});

test('one confirming station is enough when another stays silent', async () => {
  const silent = fakeClient('connected', 'unconfirmed');
  const ok = fakeClient('connected', 'ok');
  await managerWith(silent, ok).emergencyStopAll();
  assert.deepEqual(silent.calls, ['estop']);
  assert.deepEqual(ok.calls, ['estop']);
});

test('a client that throws synchronously counts as a send failure', async () => {
  const thrower = { ...fakeClient('connected', 'ok'), setTrackPower: () => { throw new Error('boom'); } };
  await rejectsWith(managerWith(thrower).setTrackPower(true), 'CENTRAL_SEND_FAILED');
});

// ── Roles ──────────────────────────────────────────────────────────────────

test('a feedback-only station gets no drive command, nor the e-stop, nor accessories', async () => {
  const drive = fakeClient('connected', 'ok');
  const feedback = fakeClient('connected', 'ok');
  const manager = managerWith([drive, ['drive', 'accessories']], [feedback, ['feedback']]);
  await manager.emergencyStopAll();
  await manager.setLocoSpeed(3, 10, true);
  await manager.setLocoFunction(3, 0, true);
  await manager.setTrackPower(true);
  manager.setAccessoryOutput(5, true, true);
  manager.setExtendedAccessory(6, 2);
  assert.deepEqual(drive.calls, ['estop', 'speed', 'function', 'power', 'accessory', 'extAccessory']);
  assert.deepEqual(feedback.calls, []);
});

test('NO_CENTRAL when the only connected station is feedback-only', async () => {
  const manager = managerWith([fakeClient('connected', 'ok'), ['feedback']]);
  await rejectsWith(manager.emergencyStopAll(), 'NO_CENTRAL');
  await rejectsWith(manager.setLocoSpeed(3, 10, true), 'NO_CENTRAL');
});

test('accessory commands go only to the accessories stations', () => {
  const drive = fakeClient('connected', 'ok');
  const accessories = fakeClient('connected', 'ok');
  const manager = managerWith([drive, ['drive']], [accessories, ['accessories']]);
  manager.setAccessoryOutput(5, true, true);
  assert.deepEqual(drive.calls, []);
  assert.deepEqual(accessories.calls, ['accessory']);
});

test('each feedback station runs its own poll plan; a drive-only station is never polled', () => {
  const a = fakeClient('connected', 'ok');
  const b = fakeClient('connected', 'ok');
  const driveOnly = fakeClient('connected', 'ok');
  const manager = managerWith([a, ['drive', 'feedback']], [b, ['feedback']], [driveOnly, ['drive']]);
  manager.executePollPlans(new Map([
    ['c0', { rbusGroups: [0], loconet: false, can: false }],
    ['c1', { rbusGroups: [1], loconet: true, can: true }],
    ['c2', { rbusGroups: [0], loconet: false, can: false }],
  ]));
  assert.deepEqual(a.calls, ['poll-rbus-0']);
  assert.deepEqual(b.calls, ['poll-rbus-1', 'poll-loconet', 'poll-can']);
  assert.deepEqual(driveOnly.calls, []);
});

test('roles announced by the cloud: a list is filtered, anything else means every role', () => {
  assert.deepEqual(parseCentralRoles(['feedback', 'bogus']), ['feedback']);
  assert.deepEqual(parseCentralRoles([]), []);
  assert.deepEqual(parseCentralRoles(undefined), ['drive', 'accessories', 'feedback']);
  assert.deepEqual(parseCentralRoles('primary'), ['drive', 'accessories', 'feedback']);
});

// ── Watched loco addresses (train tracking) ─────────────────────────────────

test('watchLocos subscribes each new address on every connected drive station', () => {
  const z21 = fakeClient('connected', 'ok');
  const feedback = fakeClient('connected', 'ok');
  const manager = managerWith(z21, [feedback, ['feedback']]);
  manager.watchLocos([3, 4]);
  manager.watchLocos([3, 4, 5]);
  assert.deepEqual(z21.calls, ['subscribe-3', 'subscribe-4', 'subscribe-5']);
  assert.deepEqual(feedback.calls, []);
});

test('a drive station reconnecting is subscribed to every watched address again', () => {
  const z21 = fakeClient('disconnected', 'ok');
  const manager = managerWith(z21);
  manager.watchLocos([3, 4]);
  assert.deepEqual(z21.calls, []);
  (manager as unknown as { setStatus: (id: string, s: string) => void }).setStatus('c0', 'connected');
  assert.deepEqual(z21.calls, ['subscribe-3', 'subscribe-4']);
});

test('past 16 addresses, only the first 16 are subscribed', () => {
  const z21 = fakeClient('connected', 'ok');
  const manager = managerWith(z21);
  manager.watchLocos(Array.from({ length: 17 }, (_, i) => i + 1));
  assert.equal(z21.calls.length, 16);
  assert.ok(!z21.calls.includes('subscribe-17'));
});
