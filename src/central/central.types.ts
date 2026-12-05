/**
 * What a command station is used for. A station may have any of them.
 * - drive:       speed, functions, track power and the emergency stop.
 * - accessories: turnout and signal commands.
 * - feedback:    its occupancy reports are matched to sensors.
 */
export type CentralRole = 'drive' | 'accessories' | 'feedback';

export const ALL_CENTRAL_ROLES: readonly CentralRole[] = ['drive', 'accessories', 'feedback'];

export interface CentralConfig {
  id: string;
  name: string;
  type: string;
  network: { host: string; port: number };
  role: CentralRole[];
}

/**
 * The roles the cloud announced for a station. A cloud older than the roles sends none (or the
 * old "primary"): such a station did everything, so it keeps doing everything. Unknown values
 * are dropped.
 */
export function parseCentralRoles(value: unknown): CentralRole[] {
  if (!Array.isArray(value)) return [...ALL_CENTRAL_ROLES];
  return ALL_CENTRAL_ROLES.filter(role => value.includes(role));
}

export type CentralStatus = 'connecting' | 'connected' | 'disconnected' | 'error';

export interface CentralConnectionStatus {
  id: string;
  name: string;
  type: string;
  role: CentralRole[];
  status: CentralStatus;
}

/**
 * Why a drive command reached no command station.
 * - NO_CENTRAL: no station with the command's role is connected.
 * - CENTRAL_SEND_FAILED: sending failed on every connected station.
 * - ESTOP_UNCONFIRMED: the e-stop was sent but no station broadcast LAN_X_BC_STOPPED in time.
 */
export type CentralCommandErrorCode = 'NO_CENTRAL' | 'CENTRAL_SEND_FAILED' | 'ESTOP_UNCONFIRMED';

export class CentralCommandError extends Error {
  constructor(readonly code: CentralCommandErrorCode, message: string) {
    super(message);
    this.name = 'CentralCommandError';
  }
}

/** Thrown by a station client when its e-stop confirmation does not arrive in time. */
export class EstopUnconfirmedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EstopUnconfirmedError';
  }
}
