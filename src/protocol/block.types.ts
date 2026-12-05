/**
 * A connection from one side of a block to a neighbouring block.
 * When `viaAccessoryId` is absent the connection is unconditional.
 * When present, `accessoryPosition` must also be set.
 */
export type BlockConnection =
  | {
      toBlockId: string;
      toSide: 'A' | 'B';
      viaAccessoryId?: never;
      accessoryPosition?: never;
    }
  | {
      toBlockId: string;
      toSide: 'A' | 'B';
      viaAccessoryId: string;
      accessoryPosition: 'straight' | 'deviated';
    };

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
 * sideA / sideB represent the two physical ends of the section.
 * A train entering from sideA exits from sideB and vice versa.
 * The labels A/B are direction-neutral; the UI may display custom labels.
 */
export interface Block {
  id: string;
  workspaceId: string;
  infraId: string;
  name: string;
  sensors: BlockSensor[];
  sideA: BlockConnection[];
  sideB: BlockConnection[];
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
