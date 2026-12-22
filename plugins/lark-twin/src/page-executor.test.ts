import assert from 'node:assert/strict';
import test from 'node:test';
import type { PluginAgentBackendSummary, PluginHost } from '@riffet/plugin-api';
import { createBackendCache } from './page-executor.js';

test('createBackendCache falls back on slow cold fetch and serves cached items once ready', async () => {
  let resolveList!: (items: PluginAgentBackendSummary[]) => void;
  let calls = 0;
  const host = {
    agents: {
      listBackends: () => {
        calls += 1;
        return new Promise<PluginAgentBackendSummary[]>(resolve => { resolveList = resolve; });
      },
    },
  } as unknown as PluginHost;

  const listBackends = createBackendCache(host, { ttlMs: 50, deadlineMs: 40 });
  assert.deepEqual(await listBackends(), []);
  assert.equal(calls, 1);

  const sample: PluginAgentBackendSummary[] = [
    { id: 'claude', label: 'Claude Code', available: true, supportsStopOnAbort: true },
  ];
  resolveList(sample);
  await new Promise(resolve => setTimeout(resolve, 10));

  assert.deepEqual(await listBackends(), sample);
  assert.equal(calls, 1);

  // After TTL expires, stale results are returned immediately while a background refresh starts.
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.deepEqual(await listBackends(), sample);
  assert.equal(calls, 2);
  resolveList([
    ...sample,
    { id: 'codex', label: 'Codex', available: true, supportsStopOnAbort: true },
  ]);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal((await listBackends()).length, 2);
});
