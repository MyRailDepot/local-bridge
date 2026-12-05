import test from 'node:test';
import assert from 'node:assert/strict';
import { DriveSessionService } from './drive-session.service.ts';
import type { DriveSession, SessionAccessory } from '../protocol/train.types.ts';
import type { SessionSwitch } from '../protocol/switch.types.ts';

const t1: SessionAccessory = { id: 't1', dccAddress: 5, controlModel: 'binary', position: null, aspectId: null, momentary: true, type: 'turnout' };
const turnout: SessionSwitch = {
  id: '2,0',
  routes: [{ requires: [{ accessoryId: 't1', position: 'straight' }] }, { requires: [{ accessoryId: 't1', position: 'deviated' }] }],
};

test('switch states follow every accessory change, and each change is broadcast with them', () => {
  const session = new DriveSessionService();
  const seen: DriveSession[] = [];
  session.change$.subscribe((s) => seen.push(s));
  session.setAccessories([t1]);
  session.setSwitches([turnout]);
  assert.deepEqual(session.getSession().switches, [{ id: '2,0', state: 'unknown' }]);
  session.setAccessoryState('t1', { position: 'inactive' });
  assert.deepEqual(session.getSession().switches, [{ id: '2,0', state: 'open', route: 0 }]);
  assert.deepEqual(seen.at(-1)!.switches, [{ id: '2,0', state: 'open', route: 0 }]);
  session.setAccessories([{ ...t1, position: 'active' }]);
  assert.deepEqual(session.getSession().switches, [{ id: '2,0', state: 'open', route: 1 }]);
});

test('a new switch list replaces the previous one', () => {
  const session = new DriveSessionService();
  session.setAccessories([t1]);
  session.setSwitches([turnout]);
  session.setSwitches([{ ...turnout, id: '9,9' }]);
  assert.deepEqual(session.getSession().switches?.map((s) => s.id), ['9,9']);
  assert.equal(session.getSwitch('2,0'), undefined);
  assert.equal(session.getSwitch('9,9')?.id, '9,9');
});

test('the initialisation state is broadcast, and the end of the session clears it with the switches', () => {
  const session = new DriveSessionService();
  session.setAccessories([t1]);
  session.setSwitches([turnout]);
  session.setTurnoutInit({ running: true, done: 0, total: 1 });
  assert.deepEqual(session.getSession().turnoutInit, { running: true, done: 0, total: 1 });
  session.endSession();
  assert.equal(session.getSession().switches, undefined);
  assert.equal(session.getSession().turnoutInit, undefined);
  assert.equal(session.getSwitch('2,0'), undefined);
});
