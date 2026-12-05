/**
 * Which Z21 feedback bus a sensor sits on.
 * 'rbus'    — Roco R-BUS / S88 (module 1–20, channel 1–8)
 * 'loconet' — LocoNet occupancy detector (report address, channel always 0)
 * 'can'     — Z21 CAN detector (module address, port/channel 0–7)
 */
export type FeedbackBus = 'rbus' | 'loconet' | 'can';

/**
 * occupancy — a held state (current-sensing detector): on while a train stands on it.
 * contact   — a short pulse (reed switch, infrared barrier): on while a train passes over it.
 */
export type SensorKind = 'occupancy' | 'contact';

/**
 * One feedback input — the bridge↔cloud protocol shape.
 *
 * centralId: the command station the input reports from. Two stations may each have an
 *            R-BUS module 1: the central tells them apart.
 * module:    module / report address on the bus, as reported by the z21-client 'occupancy'
 *            event (channel.address).
 * channel:   input on that module (channel.channel). R-BUS: 1–8. LocoNet: 0. CAN: 0–7.
 */
export interface Sensor {
  id: string;
  workspaceId: string;
  infraId: string;
  centralId: string;
  name: string;
  bus: FeedbackBus;
  module: number;
  channel: number;
  kind: SensorKind;
  createdDate: string;
  updatedDate?: string;
}

/**
 * on / off as last reported by the station. unknown while the station is not connected, and
 * from the moment the sensor is loaded until the station first reports it.
 */
export type SensorStateValue = 'on' | 'off' | 'unknown';

/** Ephemeral sensor state, held in bridge memory only. Broadcast as `sensor-status`. */
export interface SensorState {
  sensorId: string;
  state: SensorStateValue;
}
