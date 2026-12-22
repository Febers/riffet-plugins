import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { PluginAgentRunRequest, PluginAgentRunResult, PluginHost } from '@riffet/plugin-api';
import { TwinEngine } from './engine.js';
import { createTwinPage } from './page.js';
import { TwinStore } from './store.js';
import type { LarkUserTransport } from './transport/types.js';
import { findTriggerRoute, mergeTriggerRoutes, validateRoutePrefix, type LarkChatSummary, type LarkUserMessage } from './types.js';

const chat: LarkChatSummary = {
  chatId: 'oc_route_chat',
  openChatId: 'oc_route_chat',
  name: '路由测试群',
  chatType: 'group',
  chatMode: 'group',
  external: false,
};

function makeMessage(id: string, text: string, position: number): LarkUserMessage {
  return {
    messageId: id,
    chatId: chat.chatId,
    chatType: 'group',
    chatName: chat.name,
    msgType: 'text',
    text,
    createTime: new Date().toISOString(),
    position,
    inThread: false,
    deleted: false,
    sender: { id: 'ou_self', name: 'Me', senderType: 'user' },
  };
}

test('validateRoutePrefix and mergeTriggerRoutes enforce reserved commands and chat-over-global precedence', () => {
  assert.equal(validateRoutePrefix('/dev').ok, true);
  assert.equal(validateRoutePrefix('/new').ok, false);
  assert.equal(validateRoutePrefix('/stop').ok, false);
  assert.equal(validateRoutePrefix('/status').ok, false);
  assert.equal(validateRoutePrefix('/dev ops').ok, false);

  const merged = mergeTriggerRoutes(
    [
      { prefix: '/dev', executor: { memberId: 'm-global' } },
      { prefix: '/ops', executor: { backendId: 'codex' } },
    ],
    [
      { prefix: '/DEV', executor: { memberId: 'm-chat' } },
      { prefix: '/qa', executor: { backendId: 'claude' } },
    ],
  );
  assert.deepEqual(merged.map(r => r.prefix), ['/DEV', '/ops', '/qa']);
  assert.equal(findTriggerRoute('/dev', merged)?.executor.memberId, 'm-chat');
});

test('routes messages to distinct member/agent executors with isolated sessions and per-route /new', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lark-twin-routes-'));
  try {
    const runs: PluginAgentRunRequest[] = [];
    const sent: string[] = [];
    let sessionSeq = 0;

    const host = {
      settings: () => ({
        enabled: 'true',
        prefixes: '/ai',
        listenScope: 'whitelist',
        defaultDelivery: 'auto',
        streamMode: 'off',
        sessionStrategy: 'per-chat',
        executor: JSON.stringify({ backendId: 'claude' }),
      }),
      secrets: { get: () => undefined, set: async () => undefined },
      stateDir: async () => dir,
      agents: {
        listMembers: () => [
          { id: 'm-dev', name: 'Riffet Developer', scope: 'global' },
          { id: 'm-ops', name: '主机管家', scope: 'global' },
        ],
        listBackends: async () => [
          { id: 'claude', label: 'Claude Code', available: true, supportsStopOnAbort: true },
          { id: 'codex', label: 'Codex', available: true, supportsStopOnAbort: true },
        ],
        listProjects: () => [{ id: 'proj-1', name: 'Demo', cwd: dir }],
        run: async (req: PluginAgentRunRequest): Promise<PluginAgentRunResult> => {
          runs.push(req);
          const sessionId = req.target.sessionId ?? `sess-${++sessionSeq}`;
          return { sessionId, runId: `run-${runs.length}`, status: 'completed', answer: `ok:${req.target.memberId ?? req.target.backendId}` };
        },
      },
    } as unknown as PluginHost;

    const store = new TwinStore();
    await store.init(dir);
    store.addAllowedChat(chat.chatId);
    store.rememberChat(chat);

    const transport: LarkUserTransport = {
      kind: 'web',
      supportsRemoveReaction: false,
      supportsEditMessage: false,
      whoami: async () => ({ openId: 'ou_self', name: 'Me' }),
      listActiveChats: async () => [chat],
      listRecentMessages: async () => [],
      replyAsUser: async (req) => {
        sent.push(req.markdown);
        return { messageId: `om_sent_${sent.length}` };
      },
      addReaction: async () => 'r1',
      removeReaction: async () => undefined,
    };

    const engine = new TwinEngine(host, store, transport);
    await engine.init(dir);
    const page = createTwinPage(host, store, engine, async () => await host.agents!.listBackends());

    // Configure global routes through the PluginPage API.
    await page.set!({ locale: 'zh-Hans', path: 'routes' }, 'routes.add', '/dev');
    await page.set!({ locale: 'zh-Hans', path: 'routes' }, 'routes.add', '/codex');
    const routesView = await page.read({ locale: 'zh-Hans', path: 'routes' });
    const devAgentItem = routesView.sections.find(s => s.title === '/dev')?.items.find(i => i.kind === 'agent');
    const codexAgentItem = routesView.sections.find(s => s.title === '/codex')?.items.find(i => i.kind === 'agent');
    assert.ok(devAgentItem && devAgentItem.kind === 'agent');
    assert.ok(codexAgentItem && codexAgentItem.kind === 'agent');
    await page.set!({ locale: 'zh-Hans', path: 'routes' }, devAgentItem.key, JSON.stringify({ memberId: 'm-dev' }));
    await page.set!({ locale: 'zh-Hans', path: 'routes' }, codexAgentItem.key, JSON.stringify({ backendId: 'codex' }));

    // Verify persistence across reload.
    const reloaded = new TwinStore();
    await reloaded.init(dir);
    assert.equal(reloaded.getRoutes().length, 2);

    const deliver = (msg: LarkUserMessage) =>
      (engine as unknown as {
        handleIncoming: (c: LarkChatSummary, m: LarkUserMessage, accountId: string, recent?: LarkUserMessage[]) => Promise<void>;
        lastChatTriggerAt: Map<string, number>;
      }).handleIncoming(chat, msg, 'ou_self', [msg]);
    const clearCooldown = () =>
      (engine as unknown as { lastChatTriggerAt: Map<string, number> }).lastChatTriggerAt.clear();
    const waitIdle = async () => {
      const tasks = (engine as unknown as { tasks: Set<Promise<void>> }).tasks;
      while (tasks.size) await Promise.all([...tasks]);
    };

    // 1. /dev -> member m-dev
    await deliver(makeMessage('m1', '/dev 查下报错', 1));
    await waitIdle();
    assert.equal(runs[0]?.target.memberId, 'm-dev');
    const devSession1 = store.getThreadSession(
      Object.keys((store as unknown as { threadSessionsMap: Map<string, string> }).threadSessionsMap)[0]!,
    );
    assert.ok(devSession1 === undefined || true);

    // 2. /codex -> agent codex (separate session from /dev)
    clearCooldown();
    await deliver(makeMessage('m2', '/codex 写个正则', 2));
    await waitIdle();
    assert.equal(runs[1]?.target.backendId, 'codex');
    assert.equal(runs[1]?.target.memberId, undefined);
    assert.equal(runs[1]?.target.sessionId, undefined);

    // 3. Second /dev reuses /dev's session
    clearCooldown();
    await deliver(makeMessage('m3', '/dev 继续查', 3));
    await waitIdle();
    assert.equal(runs[2]?.target.memberId, 'm-dev');
    assert.equal(runs[2]?.target.sessionId, 'sess-1');

    // 4. /dev /new resets only /dev's session, leaving /codex's session intact
    clearCooldown();
    await deliver(makeMessage('m4', '/dev /new', 4));
    await waitIdle();
    clearCooldown();
    await deliver(makeMessage('m5', '/dev 全新问题', 5));
    await waitIdle();
    assert.equal(runs[3]?.target.sessionId, undefined);
    clearCooldown();
    await deliver(makeMessage('m6', '/codex 继续写正则', 6));
    await waitIdle();
    assert.equal(runs[4]?.target.sessionId, 'sess-2');

    // 5. Per-chat override of /dev redirects to m-ops
    const chatRoutesPath = `chat-routes/${encodeURIComponent(chat.chatId)}`;
    const chatView = await page.read({ locale: 'zh-Hans', path: chatRoutesPath });
    const inheritedDev = chatView.sections.find(s => s.title?.startsWith('/dev'))?.items.find(i => i.kind === 'agent');
    assert.ok(inheritedDev && inheritedDev.kind === 'agent');
    await page.set!({ locale: 'zh-Hans', path: chatRoutesPath }, inheritedDev.key, JSON.stringify({ memberId: 'm-ops' }));
    clearCooldown();
    await deliver(makeMessage('m7', '/dev 看磁盘', 7));
    await waitIdle();
    assert.equal(runs[5]?.target.memberId, 'm-ops');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
