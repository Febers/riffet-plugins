import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { isChatAllowed } from './guard.js';
import { resolveEffectiveChatPolicy } from './policy.js';
import { TwinStore } from './store.js';
import { resolveTwinSettings, type AuditEntry, type LarkChatSummary, type PendingDraft, type TwinSettings } from './types.js';

const cliChat: LarkChatSummary = {
  chatId: 'oc_platform', openChatId: 'oc_platform', name: 'Platform',
  chatType: 'group', chatMode: 'group', external: false,
};
const webChat: LarkChatSummary = { ...cliChat, chatId: '7123456789012345678', openChatId: undefined, name: 'platform' };

describe('effective chat policy', () => {
  it('inherits independently and preserves explicit empty, false, and zero overrides', () => {
    const settings = resolveTwinSettings({
      defaultDelivery: 'auto',
      streaming: 'true',
      executor: '{"memberId":"member-1","backendId":"codex","profileId":"p","model":"m","projectId":"project-1"}',
      sessionStrategy: 'member-main',
      replyStyle: 'thread',
      contextMessages: '5',
      triggerOnAtMe: 'true',
      atMeAllowedSenders: 'Alice,ou_b',
    });
    const store = new TwinStore();
    store.seedChatRules([], []);
    store.setChatPolicy(cliChat, {
      customPrompt: '', replySignature: '', streamMode: 'off',
      contextMessages: 0, prefixes: [], triggerOnAtMe: false, atMeAllowedSenders: [],
      triggerOnSelfMention: false,
    });

    const policy = resolveEffectiveChatPolicy(webChat, settings, store);
    assert.deepEqual(policy, {
      delivery: 'auto',
      streamMode: 'off',
      executor: { memberId: 'member-1', backendId: 'codex', profileId: 'p', model: 'm', projectId: 'project-1' },
      executorType: 'member',
      sessionStrategy: 'member-main',
      customPrompt: '',
      replyStyle: 'thread',
      replySignature: '',
      contextMessages: 0,
      prefixes: [],
      routes: [],
      triggerOnAtMe: false,
      triggerOnSelfMention: false,
      atMeAllowedSenders: [],
    });
    store.patchChatPolicy(webChat, {
      customPrompt: undefined,
      executor: { backendId: 'codex', projectId: 'alternate' },
      sessionStrategy: 'per-chat',
    });
    const updated = resolveEffectiveChatPolicy(cliChat, settings, store);
    assert.equal(updated.customPrompt, settings.customPrompt);
    assert.equal(updated.replySignature, '');
    assert.equal(updated.sessionStrategy, 'per-chat');
    assert.equal(updated.executorType, 'agent');
    assert.deepEqual(updated.executor, { backendId: 'codex', projectId: 'alternate' });
    store.clearChatPolicy(webChat);
    assert.equal(store.getChatPolicy(cliChat), undefined);
    const inherited = resolveEffectiveChatPolicy(cliChat, settings, store);
    assert.equal(inherited.streamMode, 'edit');
    assert.equal(inherited.triggerOnSelfMention, true);
  });

  it('reads legacy streaming settings and prefers an explicit stream mode', () => {
    assert.equal(resolveTwinSettings({}).streamMode, 'off');
    assert.equal(resolveTwinSettings({ streaming: 'false' }).streamMode, 'off');
    assert.equal(resolveTwinSettings({ streaming: 'true' }).streamMode, 'edit');
    assert.equal(resolveTwinSettings({ streaming: 'true', streamMode: 'off' }).streamMode, 'off');
    assert.equal(resolveTwinSettings({ streaming: 'false', streamMode: 'thread' }).streamMode, 'thread');
    const disabled = resolveTwinSettings({ triggerOnSelfMention: 'false' });
    assert.equal(disabled.triggerOnSelfMention, false);
  });

  it('prefers an explicit ID pairing across renames and ignores conflicting same-name groups', () => {
    const store = new TwinStore();
    const settings = resolveTwinSettings({});
    store.setChatPolicy(cliChat, { streamMode: 'edit', delivery: 'auto' });
    assert.equal(resolveEffectiveChatPolicy(webChat, settings, store).delivery, 'auto');

    store.rememberChat({ ...webChat, openChatId: cliChat.chatId, name: 'Renamed' });
    assert.deepEqual(store.getChatPolicy(webChat.chatId), { streamMode: 'edit', delivery: 'auto' });
    const other = { ...webChat, chatId: '7123456789012345679', name: 'Renamed' };
    assert.equal(resolveEffectiveChatPolicy(other, settings, store).delivery, 'draft');
    assert.deepEqual(store.getChatPolicy('renamed'), { streamMode: 'edit', delivery: 'auto' });

    store.setChatPolicy('Ops', { delivery: 'auto' });
    const exactName = { ...webChat, chatId: '7123456789012345680', name: 'Ops' };
    assert.equal(resolveEffectiveChatPolicy(exactName, settings, store).delivery, 'auto');
    assert.equal(resolveEffectiveChatPolicy({ ...exactName, name: 'Ops - External' }, settings, store).delivery, 'draft');
  });

  it('merges proven aliases and favors draft when both had delivery settings', () => {
    const store = new TwinStore();
    store.setChatPolicy(cliChat.chatId, { delivery: 'auto', contextMessages: 5 });
    store.setChatPolicy(webChat.chatId, { delivery: 'draft', replySignature: '' });
    store.rememberChat({ ...webChat, openChatId: cliChat.chatId });

    assert.deepEqual(store.listChatPolicies(), {
      [cliChat.chatId]: { delivery: 'draft', contextMessages: 5, replySignature: '' },
    });
    store.setChatDeliveryOverride(webChat.chatId, [cliChat.chatId], 'auto');
    assert.deepEqual(store.getChatPolicy(cliChat.chatId), { delivery: 'auto', contextMessages: 5, replySignature: '' });
  });

  it('retains legacy keyword matching and applies an explicit policy only to its chat', () => {
    const store = new TwinStore();
    const settings = resolveTwinSettings({});
    const chat = { ...cliChat, name: 'Hold Ops' };
    store.seedChatRules([], ['Ops'], ['Hold']);
    assert.equal(resolveEffectiveChatPolicy({ ...chat, name: 'Other Ops' }, settings, store).delivery, 'auto');
    assert.equal(resolveEffectiveChatPolicy(chat, settings, store).delivery, 'draft');
    assert.equal(resolveEffectiveChatPolicy({ ...chat, chatType: 'p2p' }, settings, store).delivery, 'auto');

    store.patchChatPolicy(chat, { delivery: 'auto' });
    assert.equal(resolveEffectiveChatPolicy(chat, settings, store).delivery, 'auto');
    const other = { ...chat, chatId: 'oc_other', openChatId: 'oc_other' };
    assert.equal(resolveEffectiveChatPolicy(other, settings, store).delivery, 'draft');
    store.clearChatPolicy(chat);
    assert.equal(resolveEffectiveChatPolicy(chat, settings, store).delivery, 'draft');
  });
});

describe('chat policy storage', () => {
  it('converts stored streaming booleans and rewrites only canonical overrides', async t => {
    const dir = await mkdtemp(join(import.meta.dirname, '../.lark-twin-test-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const stateFile = join(dir, 'state.json');
    await writeFile(stateFile, JSON.stringify({
      version: 3,
      chatPolicies: {
        oc_edit: { streaming: true },
        oc_off: { streaming: false },
        oc_thread: { streaming: false, streamMode: 'thread', triggerOnSelfMention: false, fetchLinkedDocs: false },
      },
    }));
    const store = new TwinStore();
    await store.init(dir);
    const expected = {
      oc_edit: { streamMode: 'edit' },
      oc_off: { streamMode: 'off' },
      oc_thread: { streamMode: 'thread', triggerOnSelfMention: false },
    };
    assert.deepEqual(store.listChatPolicies(), expected);
    await store.flush();
    assert.deepEqual(JSON.parse(await readFile(stateFile, 'utf8')).chatPolicies, expected);
  });

  it('migrates v2 delivery rules while retaining watch rules, drafts, sessions and audits', async t => {
    const dir = await mkdtemp(join(import.meta.dirname, '../.lark-twin-test-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const createdAt = new Date().toISOString();
    const draft: PendingDraft = {
      id: 'draft', chatId: cliChat.chatId, chatName: cliChat.name, chatType: 'group',
      triggerMessageId: 'trigger', triggerPrompt: 'question', inThread: false,
      executorLabel: 'member', answer: 'before editing', signature: 'signature',
      accountId: 'account', outboundCid: 'cid', createdAt,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };
    const audit: AuditEntry = {
      at: createdAt, chatId: cliChat.chatId, chatName: cliChat.name,
      triggerMessageId: 'prior-trigger', sentMessageId: 'sent', executorLabel: 'member',
      mode: 'draft-approved', preview: 'previous answer',
    };
    const stateFile = join(dir, 'state.json');
    const auditFile = join(dir, 'audit.jsonl');
    const auditLine = `${JSON.stringify(audit)}\n`;
    await writeFile(stateFile, JSON.stringify({
      version: 2,
      seenIds: ['trigger'],
      sentIds: ['sent'],
      sentCids: ['cid'],
      drafts: [draft],
      recentChats: [cliChat],
      threadSessions: { key: 'session', 'key:executor:member': 'scoped-session', 'key2:executor:member': 'another' },
      allowedChats: ['oc_platform', 'Platform'],
      autoSendChats: ['*', 'oc_platform'],
      draftOverrideChats: ['oc_platform'],
    }));
    await writeFile(auditFile, auditLine);

    const store = new TwinStore();
    await store.init(dir);
    const settings = resolveTwinSettings({});
    store.seedChatRules(['unused'], ['unused']);
    assert.deepEqual(store.allowedChats(), ['oc_platform', 'Platform']);
    assert.deepEqual(store.listChatPolicies(), { '*': { delivery: 'auto' }, oc_platform: { delivery: 'draft' } });
    assert.equal(resolveEffectiveChatPolicy(webChat, settings, store).delivery, 'draft');
    assert.equal(resolveEffectiveChatPolicy({ ...webChat, name: 'Other' }, settings, store).delivery, 'auto');
    assert.equal(store.getThreadSession('key'), 'session');
    assert.deepEqual(store.recentAudits(), [audit]);
    assert.equal(store.markSeen('trigger'), false);
    assert.equal(store.sentIds().has('sent'), true);
    assert.equal(store.sentCids().has('cid'), true);

    store.deleteThreadSessionBindings('key');
    assert.equal(store.getThreadSession('key'), undefined);
    assert.equal(store.getThreadSession('key:executor:member'), undefined);
    assert.equal(store.getThreadSession('key2:executor:member'), 'another');
    const edited = { ...draft, answer: 'after editing' };
    assert.deepEqual(store.updateDraftAnswer('draft', edited.answer), edited);
    assert.equal(store.updateDraftAnswer('unknown', 'ignored'), undefined);
    store.rememberChat({ ...webChat, openChatId: cliChat.chatId });
    store.setRecentChats([]);
    await store.flush();
    const stored = JSON.parse(await readFile(stateFile, 'utf8'));
    assert.equal(stored.version, 3);
    assert.deepEqual(stored.chatPolicies, store.listChatPolicies());
    assert.equal(await readFile(auditFile, 'utf8'), auditLine);

    const reopened = new TwinStore();
    await reopened.init(dir);
    assert.deepEqual(reopened.getDraft(draft.id), edited);
    assert.deepEqual(reopened.recentAudits(), [audit]);
    assert.equal(resolveEffectiveChatPolicy({ ...webChat, name: 'Renamed' }, settings, reopened).delivery, 'draft');
    assert.deepEqual(reopened.allowedChats(), ['oc_platform', 'Platform']);
  });
});

describe('chat identity across rename', () => {
  const group = { chatType: 'group' as const, chatMode: 'group' as const, external: false };
  const oc = 'oc_6e52aaf02640315ac2264acdca49d2b0';
  const numeric = '7703888466982996984';
  const rules = { listenScope: 'whitelist', allowedChats: [oc] } as unknown as TwinSettings;

  it('bridges a legacy oc_ rule to the numeric web chat after the group is renamed', () => {
    const store = new TwinStore();
    store.rememberChat({ chatId: oc, openChatId: oc, name: 'Codex 测试群', ...group });
    // The web channel only ever reports the numeric id; it observed the old name then the rename.
    store.rememberChat({ chatId: numeric, name: 'Codex 测试群', ...group });
    store.rememberChat({ chatId: numeric, name: 'Riffet 测试群', ...group });

    const raw: LarkChatSummary = { chatId: numeric, name: 'Riffet 测试群', ...group };
    assert.equal(isChatAllowed(raw, rules), false, 'raw renamed chat must not match by current name');

    const resolved = store.resolveChatIdentity(raw);
    assert.equal(resolved.openChatId, oc);
    assert.equal(isChatAllowed(resolved, rules), true);
    // The learned alias is stable for future renames.
    assert.equal(store.openChatId(numeric), oc);
  });

  it('does not bridge when two oc_ groups shared the old name', () => {
    const store = new TwinStore();
    store.rememberChat({ chatId: oc, openChatId: oc, name: '同名群', ...group });
    store.rememberChat({ chatId: 'oc_other', openChatId: 'oc_other', name: '同名群', ...group });
    store.rememberChat({ chatId: numeric, name: '同名群', ...group });
    store.rememberChat({ chatId: numeric, name: '新名字', ...group });
    const raw: LarkChatSummary = { chatId: numeric, name: '新名字', ...group };
    const resolved = store.resolveChatIdentity(raw);
    assert.equal(resolved.openChatId, undefined);
  });
});
