import test from 'node:test';
import assert from 'node:assert/strict';
import { STOP_GRACE_MS, TrainMotion } from './train-motion.ts';

function clock() {
  let t = 1_000_000;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

test('the stop grace is 10 s', () => {
  assert.equal(STOP_GRACE_MS, 10_000);
});

test('moving while speed > 0', () => {
  const c = clock();
  const m = new TrainMotion(c.now);
  m.recordSpeed(3, 12);
  c.advance(60_000);
  assert.equal(m.isMoving([3]), true);
});

test('still moving 9.9 s after the stop, not at 10 s', () => {
  const c = clock();
  const m = new TrainMotion(c.now);
  m.recordSpeed(3, 12);
  m.recordSpeed(3, 0);
  c.advance(9_900);
  assert.equal(m.isMoving([3]), true);
  c.advance(100);
  assert.equal(m.isMoving([3]), false);
});

test('a repeated stop order does not restart the grace', () => {
  const c = clock();
  const m = new TrainMotion(c.now);
  m.recordSpeed(3, 12);
  m.recordSpeed(3, 0);
  c.advance(8_000);
  m.recordSpeed(3, 0);
  c.advance(2_000);
  assert.equal(m.isMoving([3]), false);
});

test('a multi-loco train moves when any loco moves', () => {
  const m = new TrainMotion(clock().now);
  m.recordSpeed(4, 5);
  assert.equal(m.isMoving([3, 4]), true);
});

test('never ordered: not moving; forgotten: not moving', () => {
  const m = new TrainMotion(clock().now);
  assert.equal(m.isMoving([3]), false);
  m.recordSpeed(3, 5);
  m.forget(3);
  assert.equal(m.isMoving([3]), false);
});
