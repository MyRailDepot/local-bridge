import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Z21Client, ESTOP_CONFIRM_TIMEOUT_MS, speedByte, speedStep } from './z21.client.ts';
import { EstopUnconfirmedError } from '../central.types.ts';

/** A Z21Client whose library e-stop send is replaced by `send`. */
function clientWithSend(send: () => Promise<void>) {
  const client = new Z21Client('test', '127.0.0.1', 21105);
  const lib = (client as unknown as { lib: { system: { emergencyStop: () => Promise<void> } } }).lib;
  lib.system.emergencyStop = send;
  return client;
}

test('emergencyStop resolves when LAN_X_BC_STOPPED arrives', async (t) => {
  const client = clientWithSend(async () => { setTimeout(() => client.emit('stopped'), 20); });
  t.after(() => client.destroy());
  await client.emergencyStop();
});

test('emergencyStop catches a broadcast that arrives before the send resolves', async (t) => {
  const client = clientWithSend(() => { client.emit('stopped'); return Promise.resolve(); });
  t.after(() => client.destroy());
  await client.emergencyStop();
});

test('emergencyStop rejects with EstopUnconfirmedError without a broadcast', async (t) => {
  const client = clientWithSend(async () => {});
  t.after(() => client.destroy());
  const started = Date.now();
  await assert.rejects(client.emergencyStop(), EstopUnconfirmedError);
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= ESTOP_CONFIRM_TIMEOUT_MS - 20 && elapsed < 1_000, `waited ${elapsed} ms`);
  assert.equal(client.listenerCount('stopped'), 0, 'listener removed after the timeout');
});

test('emergencyStop rejects at once when the send fails', async (t) => {
  const client = clientWithSend(() => Promise.reject(new Error('socket closed')));
  t.after(() => client.destroy());
  const started = Date.now();
  await assert.rejects(client.emergencyStop(), /socket closed/);
  assert.ok(Date.now() - started < ESTOP_CONFIRM_TIMEOUT_MS, 'no wait for the confirmation');
  assert.equal(client.listenerCount('stopped'), 0);
});

/** A Z21Client whose library speed send is replaced by `send`. */
function clientWithSpeedSend(send: () => Promise<void>) {
  const client = new Z21Client('test', '127.0.0.1', 21105);
  const lib = (client as unknown as { lib: { engines: { setDriveEngine: () => Promise<void> } } }).lib;
  lib.engines.setDriveEngine = send;
  return client;
}

test('setLocoSpeed resolves once the speed command is sent', async (t) => {
  const client = clientWithSpeedSend(() => Promise.resolve());
  t.after(() => client.destroy());
  await client.setLocoSpeed(3, 10, true);
});

test('setLocoSpeed rejects when the speed command could not be sent (z21-client#17)', async (t) => {
  const client = clientWithSpeedSend(() => Promise.reject(new Error('EHOSTUNREACH')));
  t.after(() => client.destroy());
  await assert.rejects(client.setLocoSpeed(3, 10, true), /EHOSTUNREACH/);
});

// ── Speed byte coding (Z21 LAN protocol v1.13, §4.2) ─────────────────────────

test('speedByte codes a speed step the way the Z21 reads it, for 14, 28 and 128 steps', () => {
  assert.equal(speedByte(0, 14), 0x00);
  assert.equal(speedByte(1, 14), 0x02);
  assert.equal(speedByte(14, 14), 0x0F);
  assert.equal(speedByte(0, 28), 0x00);
  assert.equal(speedByte(1, 28), 0x02);
  assert.equal(speedByte(2, 28), 0x12);
  assert.equal(speedByte(3, 28), 0x03);
  assert.equal(speedByte(16, 28), 0x19);
  assert.equal(speedByte(28, 28), 0x1F);
  assert.equal(speedByte(0, 128), 0x00);
  assert.equal(speedByte(1, 128), 0x02);
  assert.equal(speedByte(126, 128), 0x7F);
});

test('speedByte never codes a running step as a stop or an e-stop, and speedStep reads it back', () => {
  const stops: Record<14 | 28 | 128, number[]> = { 14: [0x00, 0x01], 28: [0x00, 0x01, 0x10, 0x11], 128: [0x00, 0x01] };
  for (const steps of [14, 28, 128] as const) {
    const max = steps === 128 ? 126 : steps;
    for (let step = 0; step <= max; step++) {
      const byte = speedByte(step, steps);
      assert.equal(speedStep(byte, steps), step, `${steps} steps, step ${step}`);
      if (step > 0) assert.ok(!stops[steps].includes(byte), `${steps} steps, step ${step} sent 0x${byte.toString(16)}`);
    }
  }
});

test('setLocoSpeed sends the step coded for the Z21', async (t) => {
  const client = new Z21Client('test', '127.0.0.1', 21105);
  t.after(() => client.destroy());
  const sent: unknown[][] = [];
  const lib = (client as unknown as { lib: { engines: { setDriveEngine: (...args: unknown[]) => Promise<void> } } }).lib;
  lib.engines.setDriveEngine = (...args) => { sent.push(args); return Promise.resolve(); };
  await client.setLocoSpeed(3, 1, true, 28);
  await client.setLocoSpeed(4, 126, false);
  assert.deepEqual(sent, [[3, 0x02, true, 28], [4, 0x7F, false, 128]]);
});


// ── Running orders reported by the Z21 (train tracking) ─────────────────────

function libOf(client: Z21Client) {
  return (client as unknown as { lib: import('node:events').EventEmitter & { engines: { getEngineInfo: (a: number) => Promise<void> } } }).lib;
}

test('subscribeLoco asks the Z21 for the address info (which subscribes to it)', async (t) => {
  const client = new Z21Client('test', '127.0.0.1', 21105);
  t.after(() => client.destroy());
  const asked: number[] = [];
  libOf(client).engines.getEngineInfo = async (a: number) => { asked.push(a); };
  await client.subscribeLoco(3);
  assert.deepEqual(asked, [3]);
});

test('engineInfo is forwarded with the speed step, e-stop and stop as 0', (t) => {
  const client = new Z21Client('test', '127.0.0.1', 21105);
  t.after(() => client.destroy());
  const got: Array<{ address: number; speed: number }> = [];
  client.on('engineInfo', (e: { address: number; speed: number }) => got.push(e));
  const lib = libOf(client);
  lib.emit('engineInfo', { address: 3, speed: 5, speedSteps: 128 });
  lib.emit('engineInfo', { address: 3, speed: 1, speedSteps: 128 });
  lib.emit('engineInfo', { address: 4, speed: 0x04, speedSteps: 28 });
  lib.emit('engineInfo', { address: 4, speed: 0x01, speedSteps: 28 });
  assert.deepEqual(got, [{ address: 3, speed: 4 }, { address: 3, speed: 0 }, { address: 4, speed: 5 }, { address: 4, speed: 0 }]);
});
