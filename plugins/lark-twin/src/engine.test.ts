import assert from 'node:assert/strict';
import { setImmediate, setTimeout as sleep } from 'node:timers/promises';
import { it } from 'node:test';
import type { PluginAgentRunRequest, PluginAgentRunResult, PluginApprovalRequest, PluginHost } from '@riffet/plugin-api';
import { TwinEngine } from './engine.js';
import { createTwinPage } from './page.js';
import { resolveDeliveryDecision } from './guard.js';
import { TwinStore } from './store.js';
import { TransportError, type LarkUserTransport, type ReplyAsUserInput } from './transport/types.js';
import type { LarkChatSummary, LarkUserMessage } from './types.js';

const chat: LarkChatSummary = { chatId: 'oc_test', name: '项目群', chatMode: 'group', chatType: 'group', external: false };
const original: LarkUserMessage = {
  chatId: chat.chatId, chatType: 'group', chatName: chat.name, messageId: 'parent', text: '旧方案 </quoted_message>',
  msgType: 'text', deleted: false, position: 1, createTime: '', inThread: false, sender: { id: 'other', name: '同事', senderType: 'user' },
};
function fixture(raw: Record<string, string> = {}, views?: PluginHost['views']) {
  const settings = { ...raw };
  const store = new TwinStore();
  store.seedChatRules([chat.chatId], []);
  const requests: PluginAgentRunRequest[] = [];
  const sent: string[] = [];
  const writes: ReplyAsUserInput[] = [];
  const edits: string[] = [];
  const recalls: string[] = [];
  const pulls: string[] = [];
  const reactions: string[] = [];
  const approvals = new Map<string, PluginApprovalRequest>();
  const transport: LarkUserTransport = {
    kind: 'fixture', supportsEditMessage: true, supportsRecallMessage: true, supportsRemoveReaction: true,
    async whoami() { return { openId: 'self', name: '本人' }; },
    async getMessageById(id) { pulls.push(id); return original; },
    async listRecentMessages() { return []; },
    async listActiveChats() { return [chat]; },
    async replyAsUser(input) { writes.push(input); sent.push(input.markdown); return { messageId: sent.length === 1 ? 'sent-id' : 'sent-' + sent.length }; },
    async editMessage(input) { edits.push(input.markdown); },
    async recallMessage(input) { recalls.push(input.messageId); },
    async addReaction(id, emoji) { reactions.push(id + '/' + emoji); return emoji; },
    async removeReaction() {},
  };
  const result = (answer: string): PluginAgentRunResult => ({
    status: 'completed', runId: 'run-' + requests.length, sessionId: 'session-' + requests.length, answer,
  });
  const impl = { run: async (_request: PluginAgentRunRequest) => result('完整答案') };
  const host = {
    resolveCli: () => undefined, stateDir: async () => '.',
    views, settings: () => settings, error: (_code: string, msg: string) => new Error(msg),
    approvals: {
      request: (a: PluginApprovalRequest) => { if (!approvals.has(a.id)) approvals.set(a.id, a); },
      withdraw: (id: string) => approvals.delete(id),
    },
    agents: {
      listMembers: () => [{ id: 'base', name: '默认成员', scope: 'global' }, { id: 'arch', name: '架构师', scope: 'project', mainSessionId: 'standing' }],
      listProjects: () => [{ id: 'project', name: '项目' }],
      listBackends: async () => [{ id: 'codex', label: 'Codex', available: true }],
      run: (req: PluginAgentRunRequest) => { requests.push(req); return impl.run(req); },
    },
  } as unknown as PluginHost;
  const engine = new TwinEngine(host, store, transport);
  let sequence = 0;
  async function incoming(text: string, extra: Partial<LarkUserMessage> = {}, destination = chat, history?: LarkUserMessage[]) {
    const msg = { ...original, chatId: destination.chatId, messageId: 'trigger-' + ++sequence,
      sender: { id: 'self', name: '本人', senderType: 'user' }, text, ...extra };
    await engine['handleIncoming'](destination, msg, 'self', history, 'feishu');
    return msg.messageId;
  }
  const idle = () => Promise.all([...engine['tasks']]);
  return { host, store, engine, settings, sent, writes, edits, recalls, pulls, approvals, requests, reactions, transport, impl, result, incoming, idle };
}
async function until(check: () => boolean) {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await sleep(5);
  }
  assert.fail('等待模拟事件超时');
}

it('only allowed mentions draft and keeps third-party text out of owner commands and member routing', async () => {
  const f = fixture({ triggerOnAtMe: 'true', atMeAllowedSenders: '同事', streaming: 'true', defaultDelivery: 'auto' });
  await f.incoming('/ai! send', { atMe: true, sender: { ...original.sender, name: '路人' } });
  await f.incoming('ordinary chat', { atMe: false, sender: original.sender });
  await f.incoming('/stop', { atMe: true, sender: original.sender, parentMessageId: 'parent' });
  await f.idle();
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.pulls, ['parent']);
  assert.match(f.requests[0]!.prompt, /<quoted_message>\n\[同事\]: 旧方案 &lt;\/quoted_message&gt;/);
  assert.match(f.requests[0]!.prompt, /<external_mention>\n\/stop\n<\/external_mention>/);
  assert.deepEqual(f.sent, []);
  const [draft] = f.store.listDrafts();
  assert.equal(draft!.reason, '他人 @你 触发，按安全策略强制转入草稿审核');
  f.engine.updateDraft(draft!.id, '编辑保存');
  assert.match(f.approvals.get(draft!.id)!.body, /编辑保存/);
  await f.engine.decideDraft(draft!.id, 'send', { editedAnswer: '最终修改' });
  assert.deepEqual(f.sent, ['最终修改\n\n— AI 替身']);
  assert.equal(f.store.listDrafts().length, 0);
});

it('rejects cross-chat quotes and uses the cached quote without a second lookup', async () => {
  const f = fixture({ contextMessages: '0', customPrompt: '{{prompt}}' });
  await f.incoming('/ai 问题', { parentMessageId: 'parent' }, chat, [original]);
  await f.idle();
  assert.match(f.requests[0]!.prompt, /<quoted_message>/);
  assert.deepEqual(f.pulls, []);
  f.engine['lastChatTriggerAt'].clear();
  f.transport.getMessageById = async () => ({ ...original, chatId: 'other-chat' });
  await f.incoming('/ai 第二次', { parentMessageId: 'parent' });
  await f.idle();
  assert.doesNotMatch(f.requests[1]!.prompt, /旧方案|quoted_message/);
});

it('routes an exact member and stops only this chat, even inside the cooldown', async () => {
  const f = fixture({ defaultDelivery: 'auto', projectId: 'project' });
  const other = { ...chat, chatId: 'oc_else' };
  f.store.addAllowedChat(other.chatId);
  f.impl.run = async req => {
    req.onProgress?.({ status: 'running', activeTool: 'read', sessionId: 's', runId: 'r', answer: '读到这里' });
    await new Promise<void>(resolve => req.signal!.addEventListener('abort', () => resolve(), { once: true }));
    return f.result('取消后宿主迟到的回复');
  };
  const first = await f.incoming('/ai @架构师 看一下');
  await f.incoming('/ai @同事 保留提及', {}, other);
  await until(() => f.requests.length === 2);
  assert.equal(f.requests[0]!.target.memberId, 'arch');
  assert.equal(f.requests[0]!.target.projectId, 'project');
  assert.match(f.requests[0]!.prompt, /^看一下\n\n---\n\n/);
  assert.match(f.requests[1]!.prompt, /^@同事 保留提及\n\n---\n\n/);
  assert.equal(f.engine.activeRuns().find(r => r.triggerMessageId === first)?.activeTool, 'read');
  await f.incoming('@本人 /停', { atUserIds: ['self'] });
  await until(() => f.engine.activeRuns().length === 1);
  assert.equal(f.engine.activeRuns()[0]!.chatId, other.chatId);
  assert.ok(f.reactions.includes(first + '/DONE'));
  await f.incoming('/ai /停止', {}, other);
  await f.idle();
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.store.listDrafts(), []);
});

it('reuses per-chat sessions by executor, resets bindings, and carries member/model/project overrides', async () => {
  const f = fixture();
  f.store.setChatPolicy(chat, { sessionStrategy: 'per-chat', executor: {
    memberId: 'arch', backendId: 'codex', profileId: 'p', projectId: 'project', model: 'm',
  } });
  async function ask() {
    f.engine['lastChatTriggerAt'].clear();
    await f.incoming('/ai 下一题');
    await f.idle();
    return f.requests.at(-1)!.target;
  }
  const first = await ask();
  assert.equal(first.sessionId, undefined);
  assert.equal(first.profileId, 'p');
  assert.equal(first.model, 'm');
  assert.equal(first.projectId, 'project');
  assert.equal((await ask()).sessionId, 'session-1');
  await f.incoming('/new');
  assert.equal((await ask()).sessionId, undefined);
  f.store.patchChatPolicy(chat, { sessionStrategy: 'member-main' });
  assert.equal((await ask()).sessionId, 'standing');
  f.store.patchChatPolicy(chat, { sessionStrategy: 'fresh', executor: { backendId: 'codex', projectId: 'project' } });
  assert.equal((await ask()).memberId, undefined);
  assert.equal((await ask()).sessionId, undefined);
  await f.incoming('/status');
  await f.idle();
  assert.equal(f.requests.length, 6);
  assert.match(f.store.listDrafts().find(d => d.triggerPrompt === '/status')!.answer, /执行者：Codex.*\n发送模式：草稿/);
  assert.deepEqual(f.sent, []);
});

it('recalls a published partial on a sensitive snapshot and saves the complete final draft', async () => {
  const f = fixture({ streaming: 'true', defaultDelivery: 'auto' });
  f.impl.run = async req => {
    const progress = (answer: string) => req.onProgress!({ sessionId: 's', runId: 'r', status: 'running', answer });
    progress('正常的进度内容'.repeat(10));
    await until(() => f.sent.length === 1);
    progress('sk-' + 'q'.repeat(30));
    return f.result('最终完整说明');
  };
  await f.incoming('/ai 总结');
  await f.idle();
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.edits, []);
  assert.deepEqual(f.recalls, ['sent-id']);
  assert.equal(f.store.listDrafts()[0]!.answer, '最终完整说明');
  assert.match(f.store.listDrafts()[0]!.reason!, /敏感凭据/);
});


it('stops a queued member-main turn while another chat keeps the shared session', async () => {
  const f = fixture({ executor: JSON.stringify({ memberId: 'arch' }), sessionStrategy: 'member-main' });
  const other = { ...chat, chatId: 'oc_second' };
  f.store.addAllowedChat(other.chatId);
  let finish!: () => void;
  f.impl.run = async () => {
    await new Promise<void>(resolve => { finish = resolve; });
    return f.result('属于首个群');
  };
  await f.incoming('/ai 开始');
  await until(() => f.requests.length === 1);
  const queued = await f.incoming('/ai 排队', {}, other);
  await sleep(10);
  await f.incoming('/stop', {}, other);
  await until(() => f.reactions.includes(queued + '/DONE'));
  assert.equal(f.engine.activeRuns().length, 1);
  assert.equal(f.requests.length, 1);
  finish();
  await f.idle();
  assert.deepEqual(f.store.listDrafts().map(draft => draft.chatId), [chat.chatId]);
});

it('revokes stream delivery if the group switches to draft after the first receipt', async () => {
  const f = fixture({ streaming: 'true', defaultDelivery: 'auto' });
  f.impl.run = async req => {
    req.onProgress?.({ status: 'running', sessionId: 's', runId: 'r', answer: '可以公开的正文'.repeat(8) });
    await until(() => f.sent.length === 1);
    f.store.patchChatPolicy(chat, { delivery: 'draft' });
    return f.result('需要审核的终稿');
  };
  await f.incoming('/ai 写回复');
  await f.idle();
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.recalls, ['sent-id']);
  assert.deepEqual(f.edits, []);
  assert.equal(f.store.listDrafts()[0]!.answer, '需要审核的终稿');
});

it('forces a mention to draft before one-shot overrides and sensitive scanning', () => {
  const f = fixture({ defaultDelivery: 'auto' });
  const decision = resolveDeliveryDecision({
    chat, settings: f.engine.settings(), delivery: 'auto', override: 'auto',
    triggeredByAtMe: true, answer: 'sk-' + 'x'.repeat(30),
  });
  assert.equal(decision.mode, 'draft');
  assert.equal(decision.reason, '他人 @你 触发，按安全策略强制转入草稿审核');
});

it('invalidates the console on watch, policy, run progress and draft changes', async () => {
  const invalidations: string[] = [];
  const f = fixture({}, { invalidate: topic => invalidations.push(topic ?? '') });
  async function expectRefresh(change: () => void | Promise<unknown>) {
    const before = invalidations.length;
    await change();
    await until(() => invalidations.length > before);
    assert.equal(invalidations.at(-1), 'state');
  }
  await expectRefresh(() => { f.store.addAllowedChat('oc_other'); });
  await expectRefresh(() => { f.store.setChatPolicy(chat, { delivery: 'draft' }); });
  let finish!: () => void;
  f.impl.run = async request => {
    request.onProgress?.({ status: 'running', sessionId: 'live-session', runId: 'r', activeTool: 'read', answer: 'partial' });
    await new Promise<void>(resolve => { finish = resolve; });
    return f.result('draft');
  };
  await expectRefresh(() => f.incoming('/ai 问题'));
  assert.equal(f.engine.activeRuns()[0]?.sessionId, 'live-session');
  await expectRefresh(async () => { finish(); await f.idle(); });
  assert.equal(f.engine.activeRuns().length, 0);
  const [draft] = f.store.listDrafts();
  await expectRefresh(() => { f.engine.updateDraft(draft!.id, 'revision'); });
  await expectRefresh(() => f.engine.decideDraft(draft!.id, 'discard'));
});


it('accepts self-mentions once and fills empty instructions only from available same-chat context', async () => {
  const f = fixture({ defaultDelivery: 'draft' });
  await f.incoming('@本人 总结', { atUserIds: ['someone-else'] });
  await f.incoming('!', {}, chat, [original]);
  await f.incoming('/ai', {}, chat, [{ ...original, deleted: true }, { ...original, chatId: 'oc_other' }]);
  await f.idle();
  assert.equal(f.requests.length, 0);
  assert.deepEqual(f.reactions, []);

  await f.incoming('@本人 /ai! 总结', { atUserIds: ['self'] });
  await f.idle();
  assert.equal(f.requests.length, 1);
  assert.match(f.requests[0]!.prompt, /^总结\n\n---\n\n/);
  assert.equal(f.sent.length, 1);

  f.engine['lastChatTriggerAt'].clear();
  await f.incoming('@本人', { atMe: true, parentMessageId: 'parent' });
  await f.idle();
  assert.equal(f.requests.length, 2);
  assert.match(f.requests[1]!.prompt, /<quoted_message>/);
  assert.match(f.requests[1]!.prompt, /直接写出.*回复正文/);

  f.engine['lastChatTriggerAt'].clear();
  await f.incoming('/ai?', {}, chat, [original]);
  await f.idle();
  assert.match(f.requests[2]!.prompt, /<feishu_chat_context/);
  assert.equal(f.store.listDrafts().length, 2);

  f.engine['lastChatTriggerAt'].clear();
  f.store.setChatPolicy(chat, { triggerOnSelfMention: false });
  await f.incoming('@本人 总结', { atUserIds: ['self'] });
  await f.idle();
  assert.equal(f.requests.length, 3);
});

it('sends a replacement with independent keys even when the preview cannot be recalled', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 });
  const f = fixture({ streamMode: 'edit', defaultDelivery: 'auto' });
  let finish!: () => void;
  f.impl.run = async req => {
    req.onProgress?.({ status: 'running', sessionId: 's', runId: 'r', answer: '预览'.repeat(30) });
    await new Promise<void>(resolve => { finish = resolve; });
    return f.result('完整终稿');
  };
  f.transport.editMessage = async () => { throw new TransportError('message deleted', { retryable: false }); };
  f.transport.recallMessage = async () => { throw new Error('recall rejected'); };
  await f.incoming('/ai 总结');
  await setImmediate();
  t.mock.timers.tick(400);
  await setImmediate();
  assert.equal(f.sent.length, 1);
  finish();
  await setImmediate();
  t.mock.timers.tick(4_000);
  await f.idle();
  assert.equal(f.writes.length, 2);
  const [preview, replacement] = f.writes;
  assert.notEqual(replacement!.cid, preview!.cid);
  assert.notEqual(replacement!.idempotencyKey, preview!.idempotencyKey);
  assert.equal(replacement!.markdown, '完整终稿\n\n— AI 替身');
  assert.ok(f.store.sentCids().has(replacement!.cid!));
  assert.ok(f.store.recentAudits().some(row => row.mode === 'error' && row.preview.includes('撤回')));
  assert.deepEqual(f.store.listDrafts(), []);
});

it('keeps thread progress and final under the same root with distinct receipts; short replies keep the configured style', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 });
  const f = fixture({ streamMode: 'thread', defaultDelivery: 'auto', replyStyle: 'direct' });
  await f.incoming('/ai 快问');
  await f.idle();
  assert.deepEqual(f.writes.map(w => w.replyStyle), ['direct']);
  t.mock.timers.tick(3_000);

  let finish!: () => void;
  f.impl.run = async req => {
    req.onProgress?.({ status: 'running', activeTool: 'read', stepCount: 1, sessionId: 's', runId: 'r', answer: '私有过程' });
    await new Promise<void>(resolve => { finish = resolve; });
    return f.result('完整终稿');
  };
  const root = await f.incoming('/ai 长任务');
  await setImmediate();
  t.mock.timers.tick(10_000);
  await setImmediate();
  finish();
  await f.idle();
  assert.equal(f.writes.length, 3);
  for (const write of f.writes.slice(1)) {
    assert.equal(write.replyStyle, 'thread');
    assert.equal(write.inThread, true);
    assert.equal(write.rootMessageId, root);
    assert.equal(write.replyToMessageId, root);
    assert.doesNotMatch(write.markdown, /私有过程/);
  }
  assert.notEqual(f.writes[1]!.idempotencyKey, f.writes[2]!.idempotencyKey);
  assert.ok(f.reactions.includes(root + '/Typing'));
  assert.ok(f.reactions.includes(root + '/DONE'));
});

it('keeps a thread turn in the Inbox after a credential in a partial answer', async () => {
  const f = fixture({ streamMode: 'thread', defaultDelivery: 'auto' });
  f.impl.run = async req => {
    req.onProgress?.({ status: 'running', sessionId: 's', runId: 'r', answer: 'sk-' + 'q'.repeat(30) });
    return f.result('完整答复');
  };
  await f.incoming('/ai 总结');
  await f.idle();
  assert.deepEqual(f.sent, []);
  assert.equal(f.store.listDrafts()[0]?.answer, '完整答复');
  assert.match(f.store.listDrafts()[0]!.reason!, /敏感凭据/);
});

it('falls back to quoting the trigger only on explicit thread rejection', async () => {
  const f = fixture({ streamMode: 'thread', defaultDelivery: 'auto', replyStyle: 'thread' });
  const attempts: ReplyAsUserInput[] = [];
  const reply = f.transport.replyAsUser;
  f.transport.replyAsUser = async input => {
    attempts.push(input);
    if (!input.forceQuote) throw new TransportError('thread not supported', { uncertain: false });
    return reply(input);
  };
  const id = await f.incoming('/ai 快问');
  await f.idle();
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0]?.replyStyle, 'thread');
  assert.notEqual(attempts[0]?.cid, attempts[1]?.cid);
  assert.equal(f.writes[0]?.replyToMessageId, id);
  assert.equal(f.writes[0]?.inThread, false);
  assert.equal(f.writes[0]?.forceQuote, true);
  assert.equal(f.writes[0]?.replyStyle, 'quote');
  assert.deepEqual(f.sent, ['完整答案\n\n— AI 替身']);
});

it('waits again on the same run after the host timeout, drafts the late reply and reports a failure in the Inbox', async () => {
  const f = fixture({ defaultDelivery: 'auto' });
  let calls = 0;
  f.impl.run = async request => {
    calls += 1;
    if (calls === 1) {
      request.onProgress?.({ sessionId: 'late-session', runId: 'late-run', status: 'running', answer: '' });
      throw Object.assign(new Error('Agent run did not settle within 900s'), { code: 'PLUGIN_AGENT_TIMEOUT' });
    }
    return { status: 'completed', runId: 'late-run', sessionId: 'late-session', answer: '迟到的答案' };
  };
  await f.incoming('/ai 慢任务');
  await f.idle();
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].target.sessionId, 'late-session');
  assert.equal(f.requests[1].commandId, f.requests[0].commandId);
  assert.deepEqual(f.sent, []);
  const draft = f.store.listDrafts().find(d => d.answer === '迟到的答案');
  assert.match(draft?.reason ?? '', /超过 15 分钟/);
  assert.equal([...f.approvals.keys()].some(id => id.startsWith('failure-')), false);

  f.engine['lastChatTriggerAt'].clear();
  f.impl.run = async () => ({ status: 'failed', runId: 'r', sessionId: 's', answer: '', error: '模型不可用' });
  await f.incoming('/ai 会失败');
  await f.idle();
  const failure = [...f.approvals.values()].find(a => a.id.startsWith('failure-'));
  assert.match(failure?.body ?? '', /模型不可用/);
  assert.equal(failure?.sessionId, 's');
  assert.equal((await f.engine.decideDraft(failure!.id, 'dismiss')).message?.['zh-Hans'], '已关闭');
  assert.equal(f.approvals.has(failure!.id), false);
});

it('validates chat names and IDs on chats.add instead of accepting arbitrary rules', async () => {
  const f = fixture();
  const extraChats: LarkChatSummary[] = [
    chat,
    { chatId: 'oc_multi', name: '多组件', chatMode: 'group', chatType: 'group', external: false },
    { chatId: 'oc_multi_android', name: '多组件 Android', chatMode: 'group', chatType: 'group', external: false },
    { chatId: 'oc_multi_fe', name: '多组件大前端', chatMode: 'group', chatType: 'group', external: false },
  ];
  f.transport.searchChats = async query => extraChats.filter(c => c.name.toLowerCase().includes(query.trim().toLowerCase()));
  f.transport.getChatInfo = async id => extraChats.find(c => c.chatId === id);

  const page = createTwinPage(f.host, f.store, f.engine, async () => []);

  await assert.rejects(
    () => page.set!({ locale: 'zh-Hans', path: 'chats' }, 'chats.add', '不存在的群'),
    /未找到包含「不存在的群」的群聊/,
  );
  await assert.rejects(
    () => page.set!({ locale: 'zh-Hans', path: 'chats' }, 'chats.add', '多组'),
    /匹配到多个群聊/,
  );
  await assert.rejects(
    () => page.set!({ locale: 'zh-Hans', path: 'chats' }, 'chats.add', 'oc_missing'),
    /未找到群聊「oc_missing」/,
  );
  assert.deepEqual(f.store.allowedChats(), ['oc_test']);

  const exactRes = await page.set!({ locale: 'zh-Hans', path: 'chats' }, 'chats.add', '多组件');
  assert.equal(exactRes?.message, '已加入监听：多组件');
  assert.deepEqual(f.store.allowedChats(), ['oc_test', 'oc_multi']);
  assert.equal(f.store.chatName('oc_multi'), '多组件');
});

it('serves connection, chats, defaults and pending work from one unified root page', async () => {
  const f = fixture({ defaultDelivery: 'draft' });
  await f.incoming('/ai 帮我起草');
  await f.idle();

  const page = createTwinPage(f.host, f.store, f.engine, async () => [{ id: 'codex', label: 'Codex', available: true }]);
  const root = await page.read({ locale: 'zh-Hans' });
  assert.deepEqual(root.sections.map(s => s.id), ['pending', 'connection', 'chats', 'defaults']);
  const more = await page.read({ locale: 'zh-Hans', path: 'settings/defaults' });
  assert.equal(more.title, '更多默认设置');
  const history = await page.read({ locale: 'zh-Hans', path: 'history' });
  assert.equal(history.title, '记录');
});
