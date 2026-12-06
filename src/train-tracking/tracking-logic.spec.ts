import test from 'node:test';
import assert from 'node:assert/strict';
import { applyBlockChange, candidateTrains, place, prune, unplace } from './tracking-logic.ts';
import type { Block, BlockConnection, BlockStateValue } from '../protocol/block.types.ts';
import type { SessionAccessory, TrainTracking } from '../protocol/train.types.ts';

// t1 at the end of M: straight to S1, deviated to S2. N joins S2 with no turnout.
// L is a ladder: A1 inside, t2 straight to its B1 (towards X), deviated to its B2 (towards Y).
const S = 'straight' as const;
const D = 'deviated' as const;
const link = (fromEnd: string, toBlockId: string, toEnd: string, ...via: Array<[string, 'straight' | 'deviated']>): BlockConnection =>
  ({ fromEnd, toBlockId, toEnd, via: via.map(([accessoryId, position]) => ({ accessoryId, position })) });
const block = (id: string, sideA: BlockConnection[], sideB: BlockConnection[], extra: Partial<Block> = {}): Block =>
  ({ id, workspaceId: 'w', infraId: 'i', name: id, sensors: [], sideA, sideB, createdDate: 'd', ...extra });
const blocks: Block[] = [
  block('M', [], [link('B1', 'S1', 'A1', ['t1', S]), link('B1', 'S2', 'A1', ['t1', D])]),
  block('S1', [link('A1', 'M', 'B1', ['t1', S])], []),
  block('S2', [link('A1', 'M', 'B1', ['t1', D])], [link('B1', 'N', 'A1')]),
  block('N', [link('A1', 'S2', 'B1')], []),
  block('L', [], [link('B1', 'X', 'A1'), link('B2', 'Y', 'A1')], {
    internalRoutes: [{ fromEnd: 'A1', toEnd: 'B1', via: [{ accessoryId: 't2', position: S }] }, { fromEnd: 'A1', toEnd: 'B2', via: [{ accessoryId: 't2', position: D }] }],
  }),
  block('X', [link('A1', 'L', 'B1')], []),
  block('Y', [link('A1', 'L', 'B2')], []),
];
const turnout = (id: string, position: 'active' | 'inactive' | null): SessionAccessory =>
  ({ id, dccAddress: 1, controlModel: 'binary', position, aspectId: null, type: 'turnout' });
// Default wiring: active = deviated.
const positions = (t1: 'active' | 'inactive' | null, t2: 'active' | 'inactive' | null = 'inactive') =>
  new Map([['t1', turnout('t1', t1)], ['t2', turnout('t2', t2)]] as const);
const tracking = (trains: TrainTracking['trains'], doubtful: TrainTracking['doubtful'] = []): TrainTracking => ({ trains, doubtful });

function occupy(t: TrainTracking, blockId: string, opts: { t1?: 'active' | 'inactive' | null; t2?: 'active' | 'inactive' | null; moving?: string[]; occupied?: string[] } = {}) {
  return change(t, blockId, 'free', 'occupied', opts);
}
function change(
  t: TrainTracking, blockId: string, from: BlockStateValue, to: BlockStateValue,
  opts: { t1?: 'active' | 'inactive' | null; t2?: 'active' | 'inactive' | null; moving?: string[]; occupied?: string[] } = {},
) {
  return applyBlockChange(t, { blockId, from, to }, {
    blocks,
    accessories: positions(opts.t1 === undefined ? 'inactive' : opts.t1, opts.t2 === undefined ? 'inactive' : opts.t2),
    isMoving: (id) => (opts.moving ?? []).includes(id),
    occupied: (id) => (opts.occupied ?? []).includes(id),
  });
}

test('occupied with one reachable train: the train extends', () => {
  assert.deepEqual(occupy(tracking([{ trainId: 'a', blockIds: ['M'] }]), 'S1'), tracking([{ trainId: 'a', blockIds: ['M', 'S1'] }]));
});

test('a connection typed only on the new block still counts (either direction)', () => {
  const oneWay = [block('Z', [], []), block('W', [link('A1', 'Z', 'B1')], [])];
  assert.deepEqual(candidateTrains('W', [{ trainId: 'a', blockIds: ['Z'] }], oneWay, positions('inactive')), ['a']);
});

test('turnout set against the siding: no candidate, no train, no doubt', () => {
  const before = tracking([{ trainId: 'a', blockIds: ['M'] }]);
  assert.deepEqual(occupy(before, 'S2', { t1: 'inactive' }), before);
});

test('unknown turnout position counts as passable', () => {
  assert.deepEqual(occupy(tracking([{ trainId: 'a', blockIds: ['M'] }]), 'S2', { t1: null }), tracking([{ trainId: 'a', blockIds: ['M', 'S2'] }]));
});

test('two candidates, one moving: the moving one', () => {
  const before = tracking([{ trainId: 'a', blockIds: ['M'] }, { trainId: 'b', blockIds: ['N'] }]);
  assert.deepEqual(occupy(before, 'S2', { t1: 'active', moving: ['b'] }), tracking([{ trainId: 'a', blockIds: ['M'] }, { trainId: 'b', blockIds: ['N', 'S2'] }]));
});

test('two candidates both moving: doubtful with both', () => {
  const before = tracking([{ trainId: 'a', blockIds: ['M'] }, { trainId: 'b', blockIds: ['N'] }]);
  assert.deepEqual(occupy(before, 'S2', { t1: 'active', moving: ['a', 'b'] }).doubtful, [{ blockId: 'S2', candidateTrainIds: ['a', 'b'] }]);
});

test('two candidates none moving: doubtful', () => {
  const before = tracking([{ trainId: 'a', blockIds: ['M'] }, { trainId: 'b', blockIds: ['N'] }]);
  const after = occupy(before, 'S2', { t1: 'active' });
  assert.deepEqual(after.trains, before.trains);
  assert.deepEqual(after.doubtful, [{ blockId: 'S2', candidateTrainIds: ['a', 'b'] }]);
});

test('a block already held does not change hands when it reports occupied again', () => {
  const before = tracking([{ trainId: 'a', blockIds: ['S2'] }, { trainId: 'b', blockIds: ['N'] }]);
  assert.deepEqual(change(before, 'S2', 'unknown', 'occupied', { moving: ['b'] }), before);
});

test('free releases the block; the last block freed with no relay leaves the TCO', () => {
  const before = tracking([{ trainId: 'a', blockIds: ['M', 'S1'] }]);
  const rearFreed = change(before, 'M', 'occupied', 'free');
  assert.deepEqual(rearFreed, tracking([{ trainId: 'a', blockIds: ['S1'] }]));
  assert.deepEqual(change(rearFreed, 'S1', 'occupied', 'free'), tracking([]));
});

test('free clears a doubt on the block', () => {
  const before = tracking([], [{ blockId: 'S2', candidateTrainIds: ['a', 'b'] }]);
  assert.deepEqual(change(before, 'S2', 'occupied', 'free'), tracking([]));
});

test('the last block freed next to an occupied reachable block: a moving train moves there, sharing it', () => {
  const before = tracking([{ trainId: 'a', blockIds: ['M'] }, { trainId: 'p', blockIds: ['S1'] }]);
  const after = change(before, 'M', 'occupied', 'free', { moving: ['a'], occupied: ['S1'] });
  assert.deepEqual(after, tracking([{ trainId: 'a', blockIds: ['S1'] }, { trainId: 'p', blockIds: ['S1'] }]));
});

test('the last block freed next to an occupied block, not moving: the train leaves', () => {
  const before = tracking([{ trainId: 'a', blockIds: ['M'] }, { trainId: 'p', blockIds: ['S1'] }]);
  assert.deepEqual(change(before, 'M', 'occupied', 'free', { occupied: ['S1'] }), tracking([{ trainId: 'p', blockIds: ['S1'] }]));
});

test('unknown does not release', () => {
  const before = tracking([{ trainId: 'a', blockIds: ['M'] }]);
  assert.deepEqual(change(before, 'M', 'occupied', 'unknown'), before);
});

test("a held block's exit unreachable through its internal routes is no candidate", () => {
  const held = [{ trainId: 'a', blockIds: ['L'] }];
  assert.deepEqual(candidateTrains('Y', held, blocks, positions('inactive', 'inactive')), []);
  assert.deepEqual(candidateTrains('Y', held, blocks, positions('inactive', 'active')), ['a']);
  assert.deepEqual(candidateTrains('X', held, blocks, positions('inactive', 'inactive')), ['a']);
});

test("place makes the train the block's only train, moves it from elsewhere and clears the block's doubt", () => {
  const before = tracking(
    [{ trainId: 'a', blockIds: ['M'] }, { trainId: 'b', blockIds: ['S2'] }],
    [{ blockId: 'S2', candidateTrainIds: ['a', 'b'] }, { blockId: 'S1', candidateTrainIds: ['a', 'b'] }],
  );
  assert.deepEqual(place(before, 'a', 'S2'), tracking(
    [{ trainId: 'a', blockIds: ['S2'] }],
    [{ blockId: 'S1', candidateTrainIds: ['a', 'b'] }],
  ));
});

test('unplace removes the train and drops it from the doubts', () => {
  const before = tracking([{ trainId: 'a', blockIds: ['M'] }], [{ blockId: 'S2', candidateTrainIds: ['a', 'b'] }]);
  assert.deepEqual(unplace(before, 'a'), tracking([], [{ blockId: 'S2', candidateTrainIds: ['b'] }]));
});

test('prune drops vanished trains and blocks', () => {
  const before = tracking(
    [{ trainId: 'a', blockIds: ['M', 'gone'] }, { trainId: 'old', blockIds: ['S1'] }, { trainId: 'b', blockIds: ['gone'] }],
    [{ blockId: 'gone', candidateTrainIds: ['a'] }, { blockId: 'S2', candidateTrainIds: ['a', 'old'] }],
  );
  assert.deepEqual(prune(before, { trainIds: new Set(['a', 'b']), blockIds: new Set(['M', 'S1', 'S2']) }), tracking(
    [{ trainId: 'a', blockIds: ['M'] }],
    [{ blockId: 'S2', candidateTrainIds: ['a'] }],
  ));
});
