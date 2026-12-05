import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SensorSessionService, RELEASE_DELAY_MS } from './sensor-session.service.ts';
import type { OccupancyUpdate } from '../central/z21/z21.client.ts';
import type { Block } from '../protocol/block.types.ts';
import type { FeedbackBus, Sensor } from '../protocol/sensor.types.ts';

function sensor(id: string, overrides: Partial<Sensor> = {}): Sensor {
  return {
    id,
    workspaceId: 'ws1',
    infraId: 'infra1',
    centralId: 'z21',
    name: id,
    bus: 'rbus',
    module: 1,
    channel: 1,
    kind: 'occupancy',
    createdDate: '2026-12-05T00:00:00.000Z',
    ...overrides,
  };
}

function block(id: string, sensorIds: string[]): Block {
  return {
    id,
    workspaceId: 'ws1',
    infraId: 'infra1',
    name: id,
    sensors: sensorIds.map(sensorId => ({ sensorId })),
    sideA: [],
    sideB: [],
    createdDate: '2026-12-05T00:00:00.000Z',
  };
}

function occ(bus: FeedbackBus, channels: { address: number; channel: number; occupied: boolean }[]): OccupancyUpdate {
  return { bus, channels };
}

const on  = (module: number, channel: number) => ({ address: module, channel, occupied: true });
const off = (module: number, channel: number) => ({ address: module, channel, occupied: false });

/** A service with the given layout, its stations connected, and every sensor reported off. */
function loaded(sensors: Sensor[], blocks: Block[], centrals = ['z21']) {
  const svc = new SensorSessionService();
  svc.setConnectedCentrals(centrals);
  svc.setLayout(sensors, blocks);
  for (const s of sensors) svc.processOccupancy(s.centralId, occ(s.bus, [off(s.module, s.channel)]));
  return svc;
}

const blockState = (svc: SensorSessionService, id: string) => svc.getBlockStates().find(b => b.blockId === id)!;
const sensorState = (svc: SensorSessionService, id: string) => svc.getSensorStates().find(s => s.sensorId === id)!.state;

// ── Unknown until reported ─────────────────────────────────────────────────

test('a sensor is unknown until its station reports it, then off', () => {
  const svc = new SensorSessionService();
  svc.setConnectedCentrals(['z21']);
  svc.setLayout([sensor('s1')], [block('b1', ['s1'])]);
  assert.equal(sensorState(svc, 's1'), 'unknown');
  assert.equal(blockState(svc, 'b1').state, 'unknown');

  svc.processOccupancy('z21', occ('rbus', [off(1, 1)]));
  assert.equal(sensorState(svc, 's1'), 'off');
  assert.deepEqual(blockState(svc, 'b1'), { blockId: 'b1', state: 'free', occupied: false, activeSensorIds: [] });
});

test('a block with no sensor is unknown, never free', () => {
  const svc = loaded([], [block('b1', [])]);
  assert.equal(blockState(svc, 'b1').state, 'unknown');
});

test('a block naming a sensor that was not loaded is unknown', () => {
  const svc = loaded([sensor('s1')], [block('b1', ['s1', 'gone'])]);
  assert.equal(blockState(svc, 'b1').state, 'unknown');
});

// ── Stations ───────────────────────────────────────────────────────────────

test('two stations with the same R-BUS input feed two different sensors', () => {
  const svc = loaded(
    [sensor('s1', { centralId: 'z21' }), sensor('s2', { centralId: 'feedback' })],
    [block('b1', ['s1']), block('b2', ['s2'])],
    ['z21', 'feedback'],
  );
  svc.processOccupancy('feedback', occ('rbus', [on(1, 1)]));
  assert.equal(blockState(svc, 'b1').state, 'free');
  assert.equal(blockState(svc, 'b2').state, 'occupied');
});

test('a station that drops makes its sensors unknown at once, the others keep their state', () => {
  const svc = loaded(
    [sensor('s1', { centralId: 'z21' }), sensor('s2', { centralId: 'feedback' })],
    [block('b1', ['s1']), block('b2', ['s2'])],
    ['z21', 'feedback'],
  );
  svc.processOccupancy('feedback', occ('rbus', [on(1, 1)]));

  svc.setConnectedCentrals(['z21']);
  assert.equal(sensorState(svc, 's2'), 'unknown');
  assert.equal(blockState(svc, 'b2').state, 'unknown');
  assert.equal(blockState(svc, 'b1').state, 'free');
});

test('a station that comes back leaves its sensors unknown until it reports', () => {
  const svc = loaded([sensor('s1')], [block('b1', ['s1'])]);
  svc.setConnectedCentrals([]);
  svc.setConnectedCentrals(['z21']);
  assert.equal(sensorState(svc, 's1'), 'unknown');
  svc.processOccupancy('z21', occ('rbus', [off(1, 1)]));
  assert.equal(sensorState(svc, 's1'), 'off');
});

test('a station dropping cancels a pending release of its sensor', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const svc = loaded([sensor('s1')], [block('b1', ['s1'])]);
  svc.processOccupancy('z21', occ('rbus', [on(1, 1)]));
  svc.processOccupancy('z21', occ('rbus', [off(1, 1)]));
  svc.setConnectedCentrals([]);
  t.mock.timers.tick(RELEASE_DELAY_MS);
  assert.equal(sensorState(svc, 's1'), 'unknown');
});

// ── Several sensors per block ──────────────────────────────────────────────

test('a block is occupied when any of its sensors is on, with the active ones in A→B order', () => {
  const sensors = [sensor('a', { channel: 1 }), sensor('mid', { channel: 2 }), sensor('b', { channel: 3 })];
  const svc = loaded(sensors, [block('b1', ['a', 'mid', 'b'])]);

  svc.processOccupancy('z21', occ('rbus', [on(1, 3), on(1, 2)]));
  assert.deepEqual(blockState(svc, 'b1'), {
    blockId: 'b1', state: 'occupied', occupied: true, activeSensorIds: ['mid', 'b'],
  });
});

test('a block with one unknown sensor and none on is unknown', () => {
  const svc = loaded(
    [sensor('a', { centralId: 'z21' }), sensor('b', { centralId: 'feedback' })],
    [block('b1', ['a', 'b'])],
    ['z21', 'feedback'],
  );
  svc.setConnectedCentrals(['z21']);
  assert.equal(blockState(svc, 'b1').state, 'unknown');
  svc.processOccupancy('z21', occ('rbus', [on(1, 1)]));
  assert.equal(blockState(svc, 'b1').state, 'occupied', 'one sensor on is enough, whatever the others');
});

test('a contact sensor on shows where the train is but does not occupy the block', () => {
  const svc = loaded(
    [sensor('occ', { channel: 1 }), sensor('reed', { channel: 2, kind: 'contact' })],
    [block('b1', ['occ', 'reed'])],
  );
  svc.processOccupancy('z21', occ('rbus', [on(1, 2)]));
  assert.deepEqual(blockState(svc, 'b1'), { blockId: 'b1', state: 'free', occupied: false, activeSensorIds: ['reed'] });
});

test('one sensor may serve two blocks', () => {
  const svc = loaded([sensor('s1')], [block('b1', ['s1']), block('b2', ['s1'])]);
  svc.processOccupancy('z21', occ('rbus', [on(1, 1)]));
  assert.equal(blockState(svc, 'b1').state, 'occupied');
  assert.equal(blockState(svc, 'b2').state, 'occupied');
});

// ── Routing ────────────────────────────────────────────────────────────────

test('channels mapped to no sensor, and other buses, are ignored', () => {
  const svc = loaded([sensor('s1', { module: 2, channel: 4 })], [block('b1', ['s1'])]);
  svc.processOccupancy('z21', occ('rbus', [on(2, 5), on(1, 4)]));
  svc.processOccupancy('z21', occ('loconet', [on(2, 4)]));
  svc.processOccupancy('other', occ('rbus', [on(2, 4)]));
  assert.equal(sensorState(svc, 's1'), 'off');
});

test('a LocoNet sensor matches on channel 0', () => {
  const svc = loaded([sensor('s1', { bus: 'loconet', module: 42, channel: 0 })], [block('b1', ['s1'])]);
  svc.processOccupancy('z21', occ('loconet', [on(42, 0)]));
  assert.equal(sensorState(svc, 's1'), 'on');
});

test('the same input declared twice keeps the first sensor', () => {
  const svc = loaded([sensor('s1'), sensor('s2')], []);
  assert.deepEqual(svc.getSensorStates().map(s => s.sensorId), ['s1']);
});

// ── Release delay ──────────────────────────────────────────────────────────

test('on applies at once, off only after the release delay', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const svc = loaded([sensor('s1')], [block('b1', ['s1'])]);
  svc.processOccupancy('z21', occ('rbus', [on(1, 1)]));
  assert.equal(blockState(svc, 'b1').state, 'occupied');

  svc.processOccupancy('z21', occ('rbus', [off(1, 1)]));
  assert.equal(blockState(svc, 'b1').state, 'occupied', 'still occupied right after the off');
  t.mock.timers.tick(RELEASE_DELAY_MS);
  assert.equal(blockState(svc, 'b1').state, 'free');
});

test('a bounce (off then on within the delay) broadcasts nothing', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const svc = loaded([sensor('s1')], [block('b1', ['s1'])]);
  svc.processOccupancy('z21', occ('rbus', [on(1, 1)]));
  let emissions = 0;
  svc.blockChange$.subscribe(() => emissions++);
  svc.sensorChange$.subscribe(() => emissions++);

  svc.processOccupancy('z21', occ('rbus', [off(1, 1)]));
  svc.processOccupancy('z21', occ('rbus', [on(1, 1)]));
  t.mock.timers.tick(RELEASE_DELAY_MS);
  assert.equal(emissions, 0);
  assert.equal(sensorState(svc, 's1'), 'on');
});

test('the delay is per sensor: the train moves inside the block without the block flapping', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const svc = loaded([sensor('a', { channel: 1 }), sensor('b', { channel: 2 })], [block('b1', ['a', 'b'])]);
  svc.processOccupancy('z21', occ('rbus', [on(1, 1)]));

  svc.processOccupancy('z21', occ('rbus', [off(1, 1), on(1, 2)]));
  assert.deepEqual(blockState(svc, 'b1').activeSensorIds, ['a', 'b'], 'a is held during the delay');
  t.mock.timers.tick(RELEASE_DELAY_MS);
  assert.deepEqual(blockState(svc, 'b1').activeSensorIds, ['b']);
  assert.equal(blockState(svc, 'b1').state, 'occupied');
});

test('a contact sensor goes off at once, with no delay', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const svc = loaded([sensor('reed', { kind: 'contact' })], []);
  svc.processOccupancy('z21', occ('rbus', [on(1, 1)]));
  svc.processOccupancy('z21', occ('rbus', [off(1, 1)]));
  assert.equal(sensorState(svc, 'reed'), 'off');
});

test('several releases are flushed in one emission', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const svc = loaded([sensor('a', { channel: 1 }), sensor('b', { channel: 2 })], [block('b1', ['a']), block('b2', ['b'])]);
  svc.processOccupancy('z21', occ('rbus', [on(1, 1), on(1, 2)]));
  const emitted: unknown[] = [];
  svc.blockChange$.subscribe(b => emitted.push(b));

  svc.processOccupancy('z21', occ('rbus', [off(1, 1), off(1, 2)]));
  t.mock.timers.tick(RELEASE_DELAY_MS);
  assert.equal(emitted.length, 1);
});

// ── Layout reloads, power, clear ───────────────────────────────────────────

test('a new layout keeps the states already known (PWA reload)', () => {
  const svc = loaded([sensor('s1')], [block('b1', ['s1'])]);
  svc.processOccupancy('z21', occ('rbus', [on(1, 1)]));
  svc.setLayout([sensor('s1')], [block('b1', ['s1'])]);
  assert.equal(blockState(svc, 'b1').state, 'occupied');
});

test('a new layout cancels a pending release, so a stale timer cannot fire later', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const svc = loaded([sensor('s1')], [block('b1', ['s1'])]);
  svc.processOccupancy('z21', occ('rbus', [on(1, 1)]));
  svc.processOccupancy('z21', occ('rbus', [off(1, 1)]));
  svc.setLayout([sensor('s1')], [block('b1', ['s1'])]);
  t.mock.timers.tick(RELEASE_DELAY_MS);
  assert.equal(sensorState(svc, 's1'), 'on', 'the carried state stands until the station reports again');
});

test('a new layout always broadcasts both states', () => {
  const svc = new SensorSessionService();
  const types: string[] = [];
  svc.sensorChange$.subscribe(() => types.push('sensor'));
  svc.blockChange$.subscribe(() => types.push('block'));
  svc.setLayout([], []);
  assert.deepEqual(types, ['sensor', 'block']);
});

test('track power off turns the sensors that were on off; unknown ones stay unknown', () => {
  const svc = loaded(
    [sensor('a', { centralId: 'z21' }), sensor('b', { centralId: 'feedback' })],
    [],
    ['z21', 'feedback'],
  );
  svc.processOccupancy('z21', occ('rbus', [on(1, 1)]));
  svc.setConnectedCentrals(['z21']);
  svc.resetStates();
  assert.equal(sensorState(svc, 'a'), 'off');
  assert.equal(sensorState(svc, 'b'), 'unknown');
});

test('clear empties the layout and broadcasts it, once', () => {
  const svc = loaded([sensor('s1')], [block('b1', ['s1'])]);
  const emitted: unknown[] = [];
  svc.blockChange$.subscribe(b => emitted.push(b));
  svc.clear();
  svc.clear();
  assert.deepEqual(emitted, [[]]);
  assert.deepEqual(svc.getSensorStates(), []);
});

// ── Poll plans ─────────────────────────────────────────────────────────────

test('poll plans are per station, with R-BUS groups, LocoNet and CAN', () => {
  const svc = loaded([
    sensor('a', { centralId: 'z21', module: 3 }),
    sensor('b', { centralId: 'z21', module: 12 }),
    sensor('c', { centralId: 'z21', module: 4, channel: 2 }),
    sensor('d', { centralId: 'feedback', bus: 'loconet', module: 7, channel: 0 }),
    sensor('e', { centralId: 'feedback', bus: 'can', module: 9, channel: 3 }),
  ], [], ['z21', 'feedback']);
  assert.deepEqual(Object.fromEntries(svc.getPollPlans()), {
    z21:      { rbusGroups: [0, 1], loconet: false, can: false },
    feedback: { rbusGroups: [],     loconet: true,  can: true },
  });
});

test('no sensor, no poll plan', () => {
  assert.equal(new SensorSessionService().getPollPlans().size, 0);
});
