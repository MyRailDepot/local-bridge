import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Subject } from 'rxjs';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { TrainTrackingService } from './train-tracking.service.ts';
import { TrainMotion } from './train-motion.ts';
import { DriveSessionService } from '../drive-session/drive-session.service.ts';
import type { Block, BlockState, BlockStateValue } from '../protocol/block.types.ts';
import type { CentralManagerService } from '../central/central-manager.service.ts';
import type { SensorSessionService } from '../sensor-session/sensor-session.service.ts';

const block = (id: string, toId?: string): Block => ({
  id, workspaceId: 'w', infraId: 'i', name: id, sensors: [], createdDate: 'd', sideA: [],
  sideB: toId ? [{ fromEnd: 'B1', toBlockId: toId, toEnd: 'A1', via: [] }] : [],
});

function setup() {
  let blocks: Block[] = [block('M', 'S'), block('S')];
  let states = new Map<string, BlockStateValue>([['M', 'occupied'], ['S', 'free']]);
  const blockChange$ = new Subject<BlockState[]>();
  const stateList = (): BlockState[] => blocks.map((b) => {
    const state = states.get(b.id) ?? 'unknown';
    return { blockId: b.id, state, occupied: state === 'occupied', activeSensorIds: [] };
  });
  const sensors = { blockChange$, getBlocks: () => blocks, getBlockStates: stateList } as unknown as SensorSessionService;
  const engineInfo$ = new Subject<{ address: number; speed: number }>();
  const watched: number[][] = [];
  const manager = { engineInfo$, watchLocos: (a: number[]) => { watched.push(a); } } as unknown as CentralManagerService;
  const session = new DriveSessionService();
  const tracking = new TrainTrackingService(session, sensors, manager);
  let t = 0;
  (tracking as unknown as { motion: TrainMotion }).motion = new TrainMotion(() => t);
  tracking.onModuleInit();
  blockChange$.next(stateList());
  session.setInfra('i');
  const train = session.addTrain('rs1', 3);
  return {
    session, tracking, train, watched, engineInfo$,
    advance: (ms: number) => { t += ms; },
    set: (id: string, s: BlockStateValue) => { states = new Map(states).set(id, s); blockChange$.next(stateList()); },
    relayout: (next: Block[]) => { blocks = next; blockChange$.next(stateList()); },
    current: () => session.getSession().tracking,
  };
}

test('a session with a layout carries an empty tracking', () => {
  const { current } = setup();
  assert.deepEqual(current(), { trains: [], doubtful: [] });
});

test('a placed train extends when its neighbour occupies, and its address is watched', () => {
  const { tracking, train, set, current, watched } = setup();
  tracking.place(train.id, 'M');
  set('S', 'occupied');
  assert.deepEqual(current()?.trains, [{ trainId: train.id, blockIds: ['M', 'S'] }]);
  assert.deepEqual(watched.at(-1), [3]);
});

test('placing on a free block is refused (409), an unknown train or block is 404', () => {
  const { tracking, train } = setup();
  assert.throws(() => tracking.place(train.id, 'S'), ConflictException);
  assert.throws(() => tracking.place('nope', 'M'), NotFoundException);
  assert.throws(() => tracking.place(train.id, 'nope'), NotFoundException);
});

test('an engine-info order from another throttle makes the train moving', () => {
  const s = setup();
  const other = s.session.addTrain('rs2', 4);
  // Both reach S (M → S, and a second block T → S).
  s.relayout([block('M', 'S'), block('S'), block('T', 'S')]);
  s.set('T', 'occupied');
  s.tracking.place(s.train.id, 'M');
  s.tracking.place(other.id, 'T');
  s.engineInfo$.next({ address: 4, speed: 6 });
  s.set('S', 'occupied');
  assert.deepEqual(s.current()?.trains.find((t) => t.trainId === other.id)?.blockIds, ['T', 'S']);
});

test("the cab's own speed order counts too, with the stop grace", () => {
  const s = setup();
  const other = s.session.addTrain('rs2', 4);
  s.relayout([block('M', 'S'), block('S'), block('T', 'S')]);
  s.set('T', 'occupied');
  s.tracking.place(s.train.id, 'M');
  s.tracking.place(other.id, 'T');
  s.session.setSpeed(s.train.id, 10, 'forward');
  s.session.setSpeed(s.train.id, 0, 'forward');
  s.advance(5_000);
  s.set('S', 'occupied');
  assert.deepEqual(s.current()?.trains.find((t) => t.trainId === s.train.id)?.blockIds, ['M', 'S']);
});

test('removing the train from the session drops its position', () => {
  const { session, tracking, train, current } = setup();
  tracking.place(train.id, 'M');
  session.removeTrain(train.id);
  assert.deepEqual(current(), { trains: [], doubtful: [] });
});

test('ending the session clears the tracking', () => {
  const { session, tracking, train, current } = setup();
  tracking.place(train.id, 'M');
  session.endSession();
  assert.equal(current(), undefined);
});

test('a new layout keeps positions on blocks that still exist', () => {
  const { tracking, train, relayout, current } = setup();
  tracking.place(train.id, 'M');
  relayout([block('M')]);
  assert.deepEqual(current()?.trains, [{ trainId: train.id, blockIds: ['M'] }]);
  relayout([block('S')]);
  assert.deepEqual(current()?.trains, []);
});

test('unplace takes the train off the TCO', () => {
  const { tracking, train, current } = setup();
  tracking.place(train.id, 'M');
  tracking.unplace(train.id);
  assert.deepEqual(current()?.trains, []);
});
