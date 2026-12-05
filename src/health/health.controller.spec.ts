import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { HealthController } from './health.controller.ts';
import { setBridgeConfig } from '../bridge-config.ts';

test('/health reports the version the bridge started with, not a fixed one', () => {
  setBridgeConfig({ version: '0.2.1', localUrl: 'https://x', centralConfigs: [] });
  assert.equal(new HealthController().health().version, '0.2.1');
});
