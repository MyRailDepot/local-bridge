import type { AccessoryRequirement } from './block.types';

/**
 * A switch piece of the layout's track diagram (turnout, three-way turnout, single or double
 * slip), as the app pushes it at session start. Its routes come in the diagram catalogue's order:
 * « next » walks them in that order. A single slip has three routes, never the fourth combination.
 */
export interface SessionSwitch {
  /** The diagram cell holding the piece, e.g. "12,4". */
  id: string;
  routes: Array<{ requires: AccessoryRequirement[] }>;
}

/**
 * What a switch piece lets through now, from its accessories' current positions: open on a route,
 * closed when no route matches (a single slip in its fourth combination), unknown when a position
 * is unknown (the bridge only knows the commands it sent).
 */
export interface SwitchState {
  id: string;
  state: 'open' | 'closed' | 'unknown';
  /** The open route's index in SessionSwitch.routes. */
  route?: number;
}

/** The « set all turnouts straight » sequence, run by the bridge, seen by every client. */
export interface TurnoutInitState {
  running: boolean;
  done: number;
  total: number;
  /** Stopped because no central could take the commands. */
  failed?: boolean;
}
