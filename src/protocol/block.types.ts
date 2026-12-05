/**
 * An end of a block: where one of its cells meets the outside on the track diagram. The side is
 * its first letter: 'A1', 'A2'…, 'B1'…. A train entering by an A end leaves by a B end; a block
 * runs both ways. A block typed by hand (no diagram) has exactly A1 and B1.
 */
export type EndId = string;

/** An accessory position a path through turnouts needs, in turnout terms. */
export interface AccessoryRequirement {
  accessoryId: string;
  position: 'straight' | 'deviated';
}

/** A connection from an end of a block to an end of a neighbouring block. */
export interface BlockConnection {
  /** The end of this block the connection leaves from. */
  fromEnd: EndId;
  toBlockId: string;
  toEnd: EndId;
  /** Every accessory position the path needs; empty when the path is unconditional. */
  via: AccessoryRequirement[];
}

/** A path inside a block, from an A end to a B end, through the turnouts the block holds. */
export interface BlockInternalRoute {
  fromEnd: EndId;
  toEnd: EndId;
  via: AccessoryRequirement[];
}

/**
 * One sensor of a block. `role` is the hook for automation (braking and stopping points per
 * direction); no value is defined yet, so it is carried but never read.
 */
export interface BlockSensor {
  sensorId: string;
  role?: string;
}

/**
 * A track section (block) — the bridge↔cloud protocol shape. Occupation
 * state is NOT part of this shape — it lives in BlockState, ephemeral,
 * never persisted.
 *
 * sensors: the block's feedback inputs, ordered from side A to side B. May be empty (a block
 *          with no detection, whose state is then always unknown).
 *
 * sideA / sideB hold the connections leaving from an A end / a B end. A train entering by an A
 * end exits by a B end and vice versa; the labels are direction-neutral.
 * internalRoutes: the paths inside a block holding turnouts or several ends per side (derived from
 *                 the track diagram). Absent: the only route is A1 → B1, unconditional.
 */
export interface Block {
  id: string;
  workspaceId: string;
  infraId: string;
  name: string;
  sensors: BlockSensor[];
  sideA: BlockConnection[];
  sideB: BlockConnection[];
  internalRoutes?: BlockInternalRoute[];
  createdDate: string;
  updatedDate?: string;
}

/**
 * free     — every sensor of the block reports off.
 * occupied — at least one occupancy sensor of the block reports on.
 * unknown  — nothing reports on and at least one sensor is unknown (its station is not
 *            connected, or has not reported yet), or the block has no sensor at all.
 *            Never to be shown as free.
 */
export type BlockStateValue = 'free' | 'occupied' | 'unknown';

/**
 * Ephemeral occupation state for a block, held in bridge memory only.
 * Never persisted to Firestore. Broadcast to PWA clients via WebSocket.
 *
 * activeSensorIds: the block's sensors reporting on, in the block's A→B order: where the
 *                  train is inside the block.
 * occupied:        state === 'occupied'. Kept for the PWA versions that only read it.
 */
export interface BlockState {
  blockId: string;
  state: BlockStateValue;
  occupied: boolean;
  activeSensorIds: string[];
}
