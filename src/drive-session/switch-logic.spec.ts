import test from 'node:test';
import assert from 'node:assert/strict';
import { nextRouteCommands, straightCommands, switchState } from './switch-logic.ts';
import type { SessionAccessory } from '../protocol/train.types.ts';
import type { SessionSwitch } from '../protocol/switch.types.ts';

const acc = (id: string, position: 'active' | 'inactive' | null, extra: Partial<SessionAccessory> = {}): SessionAccessory =>
  ({ id, dccAddress: 1, controlModel: 'binary', position, aspectId: null, momentary: true, type: 'turnout', ...extra });
const map = (...list: SessionAccessory[]) => new Map(list.map((a) => [a.id, a] as const));
const S = 'straight' as const;
const D = 'deviated' as const;
const req = (accessoryId: string, position: 'straight' | 'deviated') => ({ accessoryId, position });

const turnout: SessionSwitch = { id: '2,0', routes: [{ requires: [req('t1', S)] }, { requires: [req('t1', D)] }] };
// A TJD: accessory s0 picks the left end, s1 the right end; four routes.
const tjd: SessionSwitch = {
  id: '5,5',
  routes: [
    { requires: [req('s0', S), req('s1', S)] }, { requires: [req('s0', S), req('s1', D)] },
    { requires: [req('s0', D), req('s1', S)] }, { requires: [req('s0', D), req('s1', D)] },
  ],
};
// A TJS: no (deviated, straight) route.
const tjs: SessionSwitch = {
  id: '6,6',
  routes: [{ requires: [req('s0', S), req('s1', S)] }, { requires: [req('s0', S), req('s1', D)] }, { requires: [req('s0', D), req('s1', D)] }],
};

test('a turnout is open on the route its position gives, read through its wiring', () => {
  assert.deepEqual(switchState(turnout, map(acc('t1', 'inactive'))), { id: '2,0', state: 'open', route: 0 });
  assert.deepEqual(switchState(turnout, map(acc('t1', 'active'))), { id: '2,0', state: 'open', route: 1 });
  assert.deepEqual(switchState(turnout, map(acc('t1', 'inactive', { deviatedPosition: 'inactive' }))), { id: '2,0', state: 'open', route: 1 });
});

test('a turnout whose position is unknown is unknown', () => {
  assert.deepEqual(switchState(turnout, map(acc('t1', null))), { id: '2,0', state: 'unknown' });
  assert.deepEqual(switchState(turnout, map()), { id: '2,0', state: 'unknown' });
});

test('a single slip in its fourth combination is closed', () => {
  assert.deepEqual(switchState(tjs, map(acc('s0', 'active'), acc('s1', 'inactive'))), { id: '6,6', state: 'closed' });
});

test('next route: one command, following the wiring', () => {
  assert.deepEqual(nextRouteCommands(turnout, map(acc('t1', 'inactive'))), [{ accessoryId: 't1', position: 'active' }]);
  assert.deepEqual(nextRouteCommands(turnout, map(acc('t1', 'active', { deviatedPosition: 'inactive' }))), [{ accessoryId: 't1', position: 'inactive' }]);
  assert.deepEqual(nextRouteCommands(turnout, map(acc('t1', 'active'))), [{ accessoryId: 't1', position: 'inactive' }]);
});

test('next route of a double slip only moves the accessory that changes', () => {
  assert.deepEqual(nextRouteCommands(tjd, map(acc('s0', 'inactive'), acc('s1', 'inactive'))), [{ accessoryId: 's1', position: 'active' }]);
});

test('from unknown or closed, next is the first route, skipping accessories already in place', () => {
  assert.deepEqual(nextRouteCommands(tjd, map(acc('s0', null), acc('s1', null))), [
    { accessoryId: 's0', position: 'inactive' }, { accessoryId: 's1', position: 'inactive' },
  ]);
  assert.deepEqual(nextRouteCommands(tjs, map(acc('s0', 'active'), acc('s1', 'inactive'))), [{ accessoryId: 's0', position: 'inactive' }]);
});

test('cycling a single slip never reaches the fourth combination', () => {
  const states = new Map([['s0', acc('s0', 'inactive')], ['s1', acc('s1', 'inactive')]]);
  for (let i = 0; i < 6; i++) {
    const cmds = nextRouteCommands(tjs, states);
    assert.ok(Array.isArray(cmds));
    for (const c of cmds) states.set(c.accessoryId, { ...states.get(c.accessoryId)!, position: c.position });
    assert.notDeepEqual(switchState(tjs, states).state, 'closed');
  }
});

test('an accessory the session does not know makes the order fail', () => {
  assert.equal(nextRouteCommands(tjd, map(acc('s0', 'inactive'))), 'unknown-accessory');
});

test('straight commands: every turnout, following its wiring, nothing else', () => {
  assert.deepEqual(
    straightCommands([acc('t1', null), acc('t2', 'active', { deviatedPosition: 'inactive' }), acc('sig', null, { type: 'signal' })]),
    [{ accessoryId: 't1', position: 'inactive' }, { accessoryId: 't2', position: 'active' }],
  );
});
