// The rules that follow placed trains from block to block (spec 2026-12-06-tco-train-tracking-design.md,
// « The tracking rules »). Pure: the tracking service feeds it block changes, the turnouts' positions
// and who is moving, and keeps the result.
import type { AccessoryRequirement, Block, BlockConnection, BlockStateValue } from '../protocol/block.types';
import type { SessionAccessory, TrainTracking } from '../protocol/train.types';
import { outputFor } from '../drive-session/switch-logic';

type Accessories = Map<string, SessionAccessory>;

export interface TrackingContext {
  blocks: Block[];
  accessories: Accessories;
  isMoving: (trainId: string) => boolean;
  occupied: (blockId: string) => boolean;
}

/** A turnout in the required position; an unknown accessory or position counts as passable. */
export function requirementMet(req: AccessoryRequirement, accessories: Accessories): boolean {
  const acc = accessories.get(req.accessoryId);
  if (!acc || acc.position === null) return true;
  return acc.position === outputFor(req.position, acc);
}

const allMet = (via: AccessoryRequirement[], accessories: Accessories) => via.every((r) => requirementMet(r, accessories));
const connections = (b: Block): BlockConnection[] => [...b.sideA, ...b.sideB];

/** A train inside `block` can get to its end `end`: an internal route touching it is open. */
function endReachable(block: Block, end: string, accessories: Accessories): boolean {
  const routes = block.internalRoutes ?? [];
  if (routes.length === 0) return true;
  return routes.some((r) => (r.fromEnd === end || r.toEnd === end) && allMet(r.via, accessories));
}

/** A train in `from` can enter `toId` through an open connection (typed on either block). */
function reaches(from: Block, toId: string, byId: Map<string, Block>, accessories: Accessories): boolean {
  if (from.id === toId) return false;
  for (const c of connections(from)) {
    if (c.toBlockId === toId && allMet(c.via, accessories) && endReachable(from, c.fromEnd, accessories)) return true;
  }
  const to = byId.get(toId);
  for (const c of to ? connections(to) : []) {
    if (c.toBlockId === from.id && allMet(c.via, accessories) && endReachable(from, c.toEnd, accessories)) return true;
  }
  return false;
}

const indexBlocks = (blocks: Block[]) => new Map(blocks.map((b) => [b.id, b] as const));

/** The placed trains that could have entered `blockId`, given the turnouts' current positions. */
export function candidateTrains(blockId: string, held: TrainTracking['trains'], blocks: Block[], accessories: Accessories): string[] {
  const byId = indexBlocks(blocks);
  return held
    .filter((t) => !t.blockIds.includes(blockId) && t.blockIds.some((id) => {
      const from = byId.get(id);
      return from !== undefined && reaches(from, blockId, byId, accessories);
    }))
    .map((t) => t.trainId);
}

const withoutEmpty = (trains: TrainTracking['trains']) => trains.filter((t) => t.blockIds.length > 0);

function onOccupied(tracking: TrainTracking, blockId: string, ctx: TrackingContext): TrainTracking {
  if (tracking.trains.some((t) => t.blockIds.includes(blockId))) return tracking;
  const candidates = candidateTrains(blockId, tracking.trains, ctx.blocks, ctx.accessories);
  if (candidates.length === 0) return tracking;
  const moving = candidates.filter(ctx.isMoving);
  const winner = candidates.length === 1 ? candidates[0] : moving.length === 1 ? moving[0] : undefined;
  const doubtful = tracking.doubtful.filter((d) => d.blockId !== blockId);
  if (winner === undefined) return { trains: tracking.trains, doubtful: [...doubtful, { blockId, candidateTrainIds: candidates }] };
  return {
    trains: tracking.trains.map((t) => (t.trainId === winner ? { ...t, blockIds: [...t.blockIds, blockId] } : t)),
    doubtful,
  };
}

function onFree(tracking: TrainTracking, blockId: string, ctx: TrackingContext): TrainTracking {
  const byId = indexBlocks(ctx.blocks);
  const freed = byId.get(blockId);
  const trains: TrainTracking['trains'] = [];
  for (const t of tracking.trains) {
    if (!t.blockIds.includes(blockId)) { trains.push(t); continue; }
    const rest = t.blockIds.filter((id) => id !== blockId);
    if (rest.length > 0) { trains.push({ ...t, blockIds: rest }); continue; }
    // Its last block freed: a moving train ran into a block where stock already stood.
    if (!freed || !ctx.isMoving(t.trainId)) continue;
    const next = ctx.blocks.filter((b) => ctx.occupied(b.id) && reaches(freed, b.id, byId, ctx.accessories));
    if (next.length === 1) trains.push({ ...t, blockIds: [next[0]!.id] });
  }
  return { trains, doubtful: tracking.doubtful.filter((d) => d.blockId !== blockId) };
}

/** One block's state change. Only `free` releases a block; `unknown` keeps it. */
export function applyBlockChange(
  tracking: TrainTracking,
  change: { blockId: string; from: BlockStateValue; to: BlockStateValue },
  ctx: TrackingContext,
): TrainTracking {
  if (change.to === change.from) return tracking;
  if (change.to === 'occupied') return onOccupied(tracking, change.blockId, ctx);
  if (change.to === 'free') return onFree(tracking, change.blockId, ctx);
  return tracking;
}

/** Places a train on a block: its only train from now on, the train leaving wherever it was. */
export function place(tracking: TrainTracking, trainId: string, blockId: string): TrainTracking {
  const others = tracking.trains
    .filter((t) => t.trainId !== trainId)
    .map((t) => ({ ...t, blockIds: t.blockIds.filter((id) => id !== blockId) }));
  return {
    trains: [...withoutEmpty(others), { trainId, blockIds: [blockId] }],
    doubtful: tracking.doubtful.filter((d) => d.blockId !== blockId),
  };
}

/** Takes a train off the TCO (it stays in the session). */
export function unplace(tracking: TrainTracking, trainId: string): TrainTracking {
  return {
    trains: tracking.trains.filter((t) => t.trainId !== trainId),
    doubtful: tracking.doubtful
      .map((d) => ({ ...d, candidateTrainIds: d.candidateTrainIds.filter((id) => id !== trainId) }))
      .filter((d) => d.candidateTrainIds.length > 0),
  };
}

/** Drops trains no longer in the session and blocks no longer in the layout. */
export function prune(tracking: TrainTracking, existing: { trainIds: Set<string>; blockIds: Set<string> }): TrainTracking {
  return {
    trains: withoutEmpty(tracking.trains
      .filter((t) => existing.trainIds.has(t.trainId))
      .map((t) => ({ ...t, blockIds: t.blockIds.filter((id) => existing.blockIds.has(id)) }))),
    doubtful: tracking.doubtful
      .filter((d) => existing.blockIds.has(d.blockId))
      .map((d) => ({ ...d, candidateTrainIds: d.candidateTrainIds.filter((id) => existing.trainIds.has(id)) }))
      .filter((d) => d.candidateTrainIds.length > 0),
  };
}
