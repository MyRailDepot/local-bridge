import type { SwitchState, TurnoutInitState } from './switch.types';

export interface TrainLoco {
  rollingStockId: string;
  dccAddress: number;
  speedSteps?: 14 | 28 | 128; // Decoder speed step mode; used for proper DCC packet encoding
}

export interface Train {
  id: string;
  locos: TrainLoco[];
  createdAt: string; // ISO 8601
  speedStep?: number;  // 0–28 current commanded step
  direction?: 'forward' | 'reverse' | 'neutral';
  functions?: Record<number, boolean>; // fn index → active state
}

export interface SessionAccessory {
  id: string;
  dccAddress: number;
  controlModel: 'binary' | 'multi-aspect';
  position: 'active' | 'inactive' | null; // binary: current position; null = unknown
  aspectId: string | null;                 // multi-aspect: current aspect; null = unknown
  momentary?: boolean;
  /** The accessory's kind: the bridge sets the turnouts straight from it. */
  type?: 'turnout' | 'signal' | 'decoupler' | 'light' | 'other';
  /** Turnouts: which output means « deviated » (it depends on the wiring). Default active. */
  deviatedPosition?: 'active' | 'inactive';
}

/**
 * Where the bridge follows trains (spec 2026-12-06-tco-train-tracking-design.md). Memory only,
 * broadcast with the session. Present whenever the session has a layout (empty lists when nothing
 * is placed): its absence tells a client it talks to a bridge older than 0.4.0.
 */
export interface TrainTracking {
  /** Placed trains and the blocks they hold (a long train crossing a joint holds two). */
  trains: Array<{ trainId: string; blockIds: string[] }>;
  /** Occupied blocks the bridge could not attribute, with the trains that could have entered them. */
  doubtful: Array<{ blockId: string; candidateTrainIds: string[] }>;
}

export interface DriveSession {
  infraId: string | null;
  trains: Train[];
  trackPower: boolean; // Whether track voltage is currently enabled
  accessories?: SessionAccessory[];
  /** The track diagram's switch pieces, as their accessories' positions leave them. */
  switches?: SwitchState[];
  /** The turnout initialisation, while it runs or once it stopped. */
  turnoutInit?: TurnoutInitState;
  /** The placed trains' blocks (bridge 0.4.0 and later). */
  tracking?: TrainTracking;
}
