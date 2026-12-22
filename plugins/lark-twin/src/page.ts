import { createHash } from 'node:crypto';
import type {
  PluginAgentBackendSummary, PluginHost, PluginPage, PluginPageItem, PluginPageOption, PluginPageProvider, PluginPageSection,
} from '@riffet/plugin-api';
import { chatWatchKeys, findChat, listConsoleChats, type ConsoleChat } from './chats.js';
import type { TwinEngine } from './engine.js';
import { defaultExecutor, executionProjects, executorLabel, executorValue, memberModelValue, projectOptions, type ExecutorCatalog } from './page-executor.js';
import { sessionLabel, sessionOptions } from './session-options.js';
import type { TwinStore } from './store.js';
import {
  DEFAULT_PROJECT_SETTING, MAX_TRIGGER_ROUTES, parseExecutor, parseListSetting, routePrefixKey, validateRoutePrefix,
  type ChatPolicy, type ChatPolicyOverride, type ExecutorTarget, type LarkChatSummary, type TriggerRoute, type TwinSettings,
} from './types.js';

const CHAT = 'chat/';
const CHAT_ROUTES = 'chat-routes/';
const DRAFT = 'draft/';
const CHATS = 'chats';
const HISTORY = 'history';
const DEFAULTS = 'settings/defaults';
const ROUTES = 'routes';
const CONTEXT_MAX = 30;
const routeHash = (prefix: string) => createHash('sha256').update(routePrefixKey(prefix)).digest('hex').slice(0, 12);

type Say = ((zh: string, en: string) => string) & { zh: boolean };
function sayer(locale: string): Say {
  const zh = locale.toLowerCase().startsWith('zh');
  return Object.assign((zhText: string, enText: string) => zh ? zhText : enText, { zh });
}

const deliveryOptions = (say: Say): PluginPageOption[] => [
  { value: 'draft', label: say('先审后发', 'Review first') },
  { value: 'auto', label: say('直发', 'Send directly') },
];
const replyOptions = (say: Say): PluginPageOption[] => [
  { value: 'quote', label: say('引用回复', 'Quote') },
  { value: 'direct', label: say('直接发送', 'New message') },
  { value: 'thread', label: say('话题内回复', 'In thread') },
];
const streamOptions = (say: Say): PluginPageOption[] => [
  { value: 'off', label: say('关闭', 'Off') },
  { value: 'edit', label: say('原地编辑', 'Edit in place'), detail: say('直发时生效，消息带「已编辑」', 'Direct sending only; shows as edited') },
  { value: 'thread', label: say('话题进度', 'Thread progress'), detail: say('长任务在话题里回报进度', 'Long runs report progress in the thread') },
];
const onOff = (say: Say): PluginPageOption[] => [{ value: 'true', label: say('开启', 'On') }, { value: 'false', label: say('关闭', 'Off') }];

const RUN_STATUS: Record<string, readonly [string, string]> = {
  starting: ['准备中', 'Starting'], queued: ['排队中', 'Queued'], running: ['运行中', 'Running'],
  waiting: ['等待操作', 'Waiting for input'], stopping: ['正在停止', 'Stopping'],
};
const AUDIT_MODE: Record<string, readonly [string, string]> = {
  auto: ['已直发', 'Sent'], 'forced-auto': ['单次直发', 'Sent once'], 'draft-approved': ['审核后发送', 'Sent after review'],
  'draft-plain': ['审核后发送', 'Sent after review'], error: ['失败', 'Failed'],
};

function chatKind(chat: Pick<ConsoleChat, 'chatType' | 'chatMode' | 'ruleKind'>, say: Say): string {
  if (chat.ruleKind === 'all') return say('所有聊天', 'All chats');
  if (chat.ruleKind === 'keyword') return say('群名规则', 'Name rule');
  if (chat.chatType === 'p2p') return say('私聊', 'Direct message');
  return chat.chatMode === 'topic' ? say('话题群', 'Topic group') : say('群聊', 'Group');
}

/** What a chat follows when it sets nothing of its own. */
function globalPolicy(settings: TwinSettings, chat: Pick<LarkChatSummary, 'chatType'>, routes: TriggerRoute[]): ChatPolicy {
  return {
    delivery: chat.chatType === 'p2p' && settings.directMessageAutoSend ? 'auto' : settings.defaultDelivery,
    streamMode: settings.streamMode, executor: settings.executor, executorType: settings.executorType,
    sessionStrategy: settings.sessionStrategy, customPrompt: settings.customPrompt, replyStyle: settings.replyStyle,
    replySignature: settings.replySignature, contextMessages: settings.contextMessages, prefixes: settings.prefixes,
    routes,
    triggerOnAtMe: settings.triggerOnAtMe, triggerOnSelfMention: settings.triggerOnSelfMention, atMeAllowedSenders: settings.atMeAllowedSenders,
  };
}

const chatPath = (chat: Pick<ConsoleChat, 'chatKey'>) => CHAT + encodeURIComponent(chat.chatKey);
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

export function createTwinPage(
  host: PluginHost,
  store: TwinStore,
  engine: TwinEngine,
  listBackends: (force?: boolean) => Promise<PluginAgentBackendSummary[]>,
): PluginPageProvider {
  async function executorCatalog(): Promise<ExecutorCatalog> {
    return { members: host.agents?.listMembers() ?? [], projects: host.agents?.listProjects() ?? [], backends: await listBackends() };
  }

  function chats(settings: TwinSettings): ConsoleChat[] {
    return listConsoleChats(store, settings, engine.recentChatIds(settings.recentChatLimit));
  }

  function chatAt(path: string | undefined, settings: TwinSettings): ConsoleChat | undefined {
    if (!path?.startsWith(CHAT)) return undefined;
    let key: string;
    try { key = decodeURIComponent(path.slice(CHAT.length)); } catch { return undefined; }
    return chats(settings).find(chat => chat.chatKey === key);
  }

  function chatLink(chat: ConsoleChat, catalog: ExecutorCatalog, say: Say): PluginPageItem {
    const watched = chat.listened || chat.explicitRule;
    const parts = [chatKind(chat, say)];
    if (watched && !chat.ruleKind) {
      parts.push(chat.effective.delivery === 'auto' ? say('直发', 'Send directly') : say('先审后发', 'Review first'));
      parts.push(executorLabel(defaultExecutor(chat.effective.executor, chat.effective.executorType, catalog), catalog, say.zh));
    }
    return {
      kind: 'link', id: `chat-${chat.chatKey}`, label: chat.name, detail: parts.filter(Boolean).join(' · '), page: chatPath(chat),
      ...(Object.keys(chat.override ?? {}).length ? { badges: [say('单独设置', 'Customized')] } : {}),
    };
  }

  function connectionSection(settings: TwinSettings, say: Say): PluginPageSection {
    const st = engine.stats();
    const cookieSaved = Boolean(host.secrets?.get('webCookie')?.trim());
    const items: PluginPageItem[] = [
      { kind: 'toggle', key: 'enabled', label: say('后台监听', 'Listen in the background'), on: settings.enabled,
        ...(!st.hostAgentsAvailable ? { detail: say('重启 Riffet 服务后才能运行 Agent', 'Restart Riffet to run Agents') } : {}) },
      {
        kind: 'row', id: 'identity', label: say('身份', 'Signed in as'),
        value: st.self?.name ?? say('未登录', 'Signed out'),
        tone: !settings.enabled ? 'neutral' : st.self && st.running ? 'ok' : 'warning',
        ...(st.lastError
          ? { detail: st.lastError }
          : !st.webAuth.loggedIn
            ? { detail: say('请点击「飞书网页扫码登录」或填写 Cookie', 'Use QR sign-in or import a cookie') }
            : {}),
        buttons: [
          { action: 'refresh', label: say('重新连接', 'Reconnect') },
          ...(st.webAuth.loggedIn || st.webAuth.regionMismatch ? [{
            action: 'web-logout', label: say('退出登录', 'Sign out'), destructive: true,
            confirm: say('退出飞书网页登录？', 'Sign out of Lark on the web?'), confirmDetail: say('清除这台服务器保存的网页凭证。', 'Removes the web credentials saved on this server.'),
          }] : []),
        ],
      },
      { kind: 'choice', key: 'webRegion', label: say('站点', 'Site'), value: settings.webRegion, options: [
        { value: 'feishu', label: say('飞书（feishu.cn）', 'Feishu (feishu.cn)') },
        { value: 'lark', label: 'Lark (larksuite.com)' },
      ] },
    ];
    if (!st.webAuth.loggedIn || cookieSaved) {
      items.push({ kind: 'text', key: 'webCookie', label: say('网页版 Cookie', 'Web cookie'), secret: true, set: cookieSaved, placeholder: 'session=…' });
    }
    if (cookieSaved) {
      items.push({ kind: 'buttons', buttons: [{ action: 'import-web-cookie', label: say('用 Cookie 登录', 'Sign in with the cookie') }] });
    }
    return {
      id: 'connection',
      title: say('连接', 'Connection'),
      items,
      footer: say('网页凭证只保存在这台服务器上。', 'Web credentials stay on this server.'),
    };
  }

  /** Single unified main page: pending work, connection, chats, common defaults, and history. */
  async function home(settings: TwinSettings, say: Say): Promise<PluginPage> {
    const catalog = await executorCatalog();
    const runs = engine.activeRuns();
    const drafts = store.listDrafts();
    const sections: PluginPageSection[] = [];

    if (runs.length || drafts.length) {
      sections.push({
        id: 'pending', title: say('待处理', 'To handle'),
        items: [
          ...runs.slice(0, 20).map((run): PluginPageItem => ({
            kind: 'row', id: `run-${run.id}`, label: run.chatName, tone: 'ok',
            detail: [run.executorLabel, RUN_STATUS[run.status] ? say(...RUN_STATUS[run.status]!) : run.status, run.activeTool].filter(Boolean).join(' · '),
            ...(run.sessionId ? { ref: { kind: 'session' as const, id: run.sessionId } } : {}),
            buttons: [{ action: 'run-stop', item: run.id, label: say('停止', 'Stop'), destructive: true, disabled: run.status === 'stopping' }],
          })),
          ...drafts.slice(0, 20).map((draft): PluginPageItem => ({
            kind: 'link', id: `draft-${draft.id}`, label: draft.chatName, page: DRAFT + draft.id,
            badges: [draft.uncertain ? say('待核对', 'To check') : say('待审核', 'To review')],
            detail: oneLine(draft.reason ?? draft.triggerPrompt),
          })),
        ],
      });
    }

    sections.push(connectionSection(settings, say));

    const all = chats(settings);
    const chosen = defaultExecutor(settings.executor, settings.executorType, catalog);
    const projects = executionProjects(catalog, chosen);
    const projectId = projects.some(project => project.id === settings.projectId) ? settings.projectId : '';
    const pickerProject = projectId || projects[0]?.id;

    sections.push({
      id: 'chats', title: say('群聊', 'Chats'),
      items: [
        { kind: 'choice', key: 'listenScope', label: say('监听范围', 'Watch'), value: settings.listenScope, options: [
          { value: 'whitelist', label: say('只监听选定的群', 'Chosen chats only') },
          { value: 'recent', label: say('最近活跃的群', 'Recently active chats') },
        ] },
        ...(settings.listenScope === 'recent' ? [{ kind: 'text' as const, key: 'recentChatLimit', label: say('最近活跃的群数', 'Recent chats'), value: String(settings.recentChatLimit), placeholder: '5' }] : []),
        ...all.filter(chat => chat.listened || chat.explicitRule).map(chat => chatLink(chat, catalog, say)),
        { kind: 'link', id: 'all-chats', label: say('全部群聊', 'All chats'), value: String(all.length), page: CHATS },
      ],
    });

    const globalRoutes = store.getRoutes();
    sections.push({
      id: 'defaults', title: say('默认规则', 'Defaults'),
      items: [
        { kind: 'agent', key: 'executor', label: say('执行者', 'Runs on'), includeMembers: true, value: executorValue(chosen), ...(pickerProject ? { projectId: pickerProject } : {}) },
        { kind: 'choice', key: 'defaultDelivery', label: say('群聊发送方式', 'Group delivery'), value: settings.defaultDelivery, options: deliveryOptions(say) },
        { kind: 'toggle', key: 'directMessageAutoSend', label: say('私聊直发', 'Send DMs directly'), on: settings.directMessageAutoSend },
        { kind: 'list', key: 'prefixes', label: say('触发前缀', 'Prefixes'), values: settings.prefixes, placeholder: '/ai' },
        { kind: 'link', id: 'routes', label: say('触发路由', 'Trigger routes'), ...(globalRoutes.length ? { value: String(globalRoutes.length) } : {}), page: ROUTES },
        { kind: 'link', id: 'more-defaults', label: say('更多默认设置', 'More defaults'), page: DEFAULTS },
        { kind: 'link', id: 'history', label: say('记录', 'History'), page: HISTORY },
      ],
    });

    return { sections, ...(runs.length ? { refreshMs: 2_000 } : {}) };
  }

  async function chatPage(chat: ConsoleChat, settings: TwinSettings, say: Say): Promise<PluginPage> {
    const recent = settings.listenScope === 'recent';
    const watch: PluginPageItem = {
      kind: 'toggle', key: 'chat.watch', label: recent && !chat.ruleKind ? say('始终监听', 'Always watch') : say('监听', 'Watch'), on: chat.explicitRule,
      ...(chat.listened && !chat.explicitRule ? { detail: say('作为最近活跃的群在监听', 'Watched as a recently active chat') } : {}),
    };
    if (chat.ruleKind) return { title: chat.name, sections: [{ id: 'watch', items: [watch] }] };

    const catalog = await executorCatalog();
    const own = chat.override ?? {};
    const global = globalPolicy(settings, chat, store.getRoutes());
    const follow = (label: string) => `${say('跟随全局', 'Global')} · ${label}`;
    const choice = (key: 'delivery' | 'replyStyle' | 'streamMode' | 'sessionStrategy', label: string, options: PluginPageOption[]): PluginPageItem => ({
      kind: 'choice', key: `chat.${key}`, label, value: own[key] ?? '',
      options: [{ value: '', label: follow(options.find(option => option.value === global[key])?.label ?? String(global[key])) }, ...options],
    });
    const flag = (key: 'triggerOnAtMe' | 'triggerOnSelfMention', label: string): PluginPageItem => ({
      kind: 'choice', key: `chat.${key}`, label, value: own[key] === undefined ? '' : String(own[key]),
      options: [{ value: '', label: follow(global[key] ? say('开启', 'On') : say('关闭', 'Off')) }, ...onOff(say)],
    });

    const globalExecutor = defaultExecutor(global.executor, global.executorType, catalog);
    const executor = own.executor;
    const chosen = executor ?? globalExecutor;
    const projects = executionProjects(catalog, chosen);
    const member = catalog.members.find(item => item.id === chosen.memberId);
    const globalProject = catalog.projects.find(project => project.id === settings.projectId)?.name;
    const pickerProject = executor?.projectId ?? projects[0]?.id;
    const execution: PluginPageItem[] = [{
      kind: 'agent', key: 'chat.executor', label: say('执行者', 'Runs on'), includeMembers: true,
      value: executor ? executorValue(executor) : '', placeholder: follow(executorLabel(globalExecutor, catalog, say.zh) || say('默认 Agent', 'Default Agent')),
      ...(pickerProject ? { projectId: pickerProject } : {}),
    }];
    if (executor?.memberId) {
      execution.push({
        kind: 'agent', key: 'chat.memberModel', label: say('成员模型', 'Member model'), value: memberModelValue(executor, catalog),
        placeholder: say('成员自己的模型', "The member's own model"), ...(pickerProject ? { projectId: pickerProject } : {}),
      });
    }
    if (!chosen.memberId || member?.scope === 'project') {
      execution.push({
        kind: 'choice', key: 'chat.project', label: say('项目', 'Project'), value: executor?.projectId ?? '',
        options: [{ value: '', label: follow(globalProject ?? say('默认项目', 'Default project')) }, ...projectOptions(projects, '').slice(1)],
      });
    }
    execution.push(
      choice('sessionStrategy', sessionLabel(say.zh), sessionOptions(say.zh)),
      { kind: 'text', key: 'chat.customPrompt', label: say('自定义 Prompt', 'Custom prompt'), value: own.customPrompt ?? '', placeholder: global.customPrompt || say('可选，附加给执行者的额外要求', 'Optional extra instructions'), multiline: true },
    );
    const mentions: PluginPageItem[] = chat.chatType === 'group' ? [
      flag('triggerOnAtMe', say('被别人 @ 时拟草稿', 'Draft when mentioned')),
      { kind: 'list', key: 'chat.atMeAllowedSenders', label: say('谁 @ 我时触发', 'Mentions from'), values: own.atMeAllowedSenders ?? [], placeholder: global.atMeAllowedSenders.join(', ') || say('不限', 'Anyone') },
    ] : [];
    const sections: PluginPageSection[] = [
      { id: 'watch', items: [watch] },
      { id: 'execution', title: say('执行', 'Execution'), items: execution },
      { id: 'reply', title: say('回复', 'Replies'), items: [
        choice('delivery', say('发送方式', 'Delivery'), deliveryOptions(say)),
        choice('replyStyle', say('回复方式', 'Reply style'), replyOptions(say)),
        choice('streamMode', say('流式更新', 'Streaming'), streamOptions(say)),
        { kind: 'text', key: 'chat.replySignature', label: say('回复签名', 'Signature'), value: own.replySignature ?? '', placeholder: global.replySignature || say('不加签名', 'None') },
      ] },
      { id: 'triggers', title: say('触发', 'Triggers'), items: [
        { kind: 'list', key: 'chat.prefixes', label: say('触发前缀', 'Prefixes'), values: own.prefixes ?? [], placeholder: global.prefixes.join(', ') },
        { kind: 'link', id: 'chat-routes', label: say('触发路由', 'Trigger routes'), ...(own.routes?.length ? { value: String(own.routes.length) } : global.routes.length ? { value: say(`跟随全局 · ${global.routes.length}`, `Global · ${global.routes.length}`) } : {}), page: CHAT_ROUTES + encodeURIComponent(chat.chatKey) },
        { kind: 'text', key: 'chat.contextMessages', label: say('附带的聊天记录', 'Chat history included'), value: own.contextMessages === undefined ? '' : String(own.contextMessages), placeholder: say(`${global.contextMessages} 条`, `${global.contextMessages} messages`) },
        ...mentions,
        flag('triggerOnSelfMention', say('自己 @ 自己时触发', 'Trigger on self-mention')),
      ] },
    ];
    if (Object.keys(own).length) {
      sections.push({ id: 'reset', items: [{ kind: 'buttons', buttons: [{
        action: 'chat-reset', item: chat.chatKey, label: say('全部改回全局设置', 'Reset to global settings'), destructive: true,
        confirm: say('这个群的设置全部改回全局？', "Reset this chat's settings to global?"),
      }] }] });
    }
    return { title: chat.name, sections };
  }

  function draftPage(id: string, say: Say): PluginPage {
    const draft = store.getDraft(id);
    if (!draft) {
      return { title: say('草稿', 'Draft'), sections: [{ id: 'gone', items: [{ kind: 'row', id: 'gone', label: say('这条草稿已发送、丢弃或过期', 'This draft was sent, discarded or expired') }] }] };
    }
    const facts: PluginPageItem[] = [{ kind: 'row', id: 'prompt', label: say('指令', 'Asked'), detail: draft.triggerPrompt }];
    if (draft.uncertain) {
      facts.push({ kind: 'row', id: 'uncertain', label: say('上次发送没有回执', 'The last send was not confirmed'), tone: 'warning', detail: say('先到飞书核对是否已发出，再关闭草稿', 'Check Lark before closing the draft') });
    }
    if (draft.reason) facts.push({ kind: 'row', id: 'reason', label: say('转入审核的原因', 'Held for review'), detail: draft.reason });
    if (draft.sessionId) facts.push({ kind: 'row', id: 'session', label: say('会话', 'Conversation'), value: draft.executorLabel, ref: { kind: 'session', id: draft.sessionId } });
    const answer: PluginPageItem[] = draft.uncertain
      ? [{ kind: 'buttons', buttons: [{ action: 'discard-draft', item: draft.id, label: say('关闭草稿', 'Close draft'), destructive: true }] }]
      : [
        { kind: 'text', key: 'draft.answer', label: say('回复', 'Reply'), value: draft.answer, multiline: true },
        { kind: 'buttons', buttons: [
          { action: 'send-draft', item: draft.id, label: say('以本人身份发送', 'Send as me') },
          ...(draft.signature ? [{ action: 'send-draft-plain', item: draft.id, label: say('不带签名发送', 'Send without signature') }] : []),
          { action: 'discard-draft', item: draft.id, label: say('丢弃', 'Discard'), destructive: true, confirm: say('丢弃这条草稿？', 'Discard this draft?'), confirmDetail: say('丢弃后无法恢复。', 'It cannot be restored.') },
        ] },
      ];
    return { title: draft.chatName, sections: [{ id: 'facts', items: facts }, { id: 'answer', items: answer }] };
  }

  async function chatsPage(settings: TwinSettings, say: Say): Promise<PluginPage> {
    const catalog = await executorCatalog();
    const all = chats(settings);
    const watched = all.filter(chat => chat.listened || chat.explicitRule);
    const others = all.filter(chat => !chat.listened && !chat.explicitRule);
    return {
      title: say('全部群聊', 'All chats'),
      sections: [
        { id: 'add', items: [{ kind: 'text', key: 'chats.add', label: say('加入监听', 'Watch a chat'), placeholder: say('完整群名或群 ID', 'Full chat name or ID') }] },
        ...(watched.length ? [{ id: 'watched', title: say('已监听', 'Watched'), items: watched.map(chat => chatLink(chat, catalog, say)) }] : []),
        ...(others.length ? [{ id: 'others', title: say('未监听', 'Not watched'), items: others.map(chat => chatLink(chat, catalog, say)) }] : []),
      ],
    };
  }

  function historyPage(say: Say): PluginPage {
    const audits = store.recentAudits().slice(0, 100);
    return {
      title: say('记录', 'History'),
      sections: [{ id: 'history', items: audits.length ? audits.map((entry, index): PluginPageItem => ({
        kind: 'row', id: `audit-${index}-${entry.sentMessageId || entry.at}`, label: entry.chatName,
        value: say(...(AUDIT_MODE[entry.mode] ?? [entry.mode, entry.mode])), detail: oneLine(entry.preview),
        ...(entry.mode === 'error' ? { tone: 'danger' as const } : {}),
        ...(entry.sessionId ? { ref: { kind: 'session' as const, id: entry.sessionId } } : {}),
      })) : [{ kind: 'row', id: 'empty', label: say('还没有记录', 'No history yet') }] }],
    };
  }

  async function defaultsPage(settings: TwinSettings, say: Say): Promise<PluginPage> {
    const catalog = await executorCatalog();
    const chosen = defaultExecutor(settings.executor, settings.executorType, catalog);
    const projects = executionProjects(catalog, chosen);
    const projectId = projects.some(project => project.id === settings.projectId) ? settings.projectId : '';
    const pickerProject = projectId || projects[0]?.id;
    const raw = host.settings();
    const saved = parseExecutor(raw.executor);
    const inlineModel = Boolean(saved?.memberId && (saved.backendId || saved.profileId || saved.model));
    const memberDefault = inlineModel && raw.memberModelMode === 'default';
    const execution: PluginPageItem[] = [];
    if (chosen.memberId && inlineModel) {
      execution.push({ kind: 'choice', key: 'memberModelMode', label: say('成员模型', 'Member model'), value: memberDefault ? 'default' : 'override', options: [
        { value: 'default', label: say('成员自己的模型', "The member's own model") },
        { value: 'override', label: say('另选模型', 'Another model') },
      ] });
    }
    if (chosen.memberId && !memberDefault) {
      execution.push({
        kind: 'agent', key: 'memberModel', label: inlineModel ? say('另选的模型', 'Model') : say('成员模型', 'Member model'),
        value: memberModelValue(chosen, catalog), placeholder: say('成员自己的模型', "The member's own model"),
        ...(pickerProject ? { projectId: pickerProject } : {}),
      });
    }
    const member = catalog.members.find(item => item.id === chosen.memberId);
    if (settings.executorType === 'agent' || member?.scope === 'project') {
      execution.push({
        kind: 'choice', key: 'projectId', label: say('项目', 'Project'), value: projectId || DEFAULT_PROJECT_SETTING,
        options: projectOptions(projects, say('默认项目', 'Default project')).map(option => ({ ...option, value: option.value || DEFAULT_PROJECT_SETTING })),
      });
    }
    execution.push(
      { kind: 'choice', key: 'sessionStrategy', label: sessionLabel(say.zh), value: settings.sessionStrategy, options: sessionOptions(say.zh) },
      { kind: 'text', key: 'customPrompt', label: say('自定义 Prompt', 'Custom prompt'), value: settings.customPrompt, placeholder: say('可选，附加给执行者的额外要求', 'Optional extra instructions'), multiline: true },
    );
    return {
      title: say('更多默认设置', 'More defaults'),
      sections: [
        { id: 'execution', title: say('执行', 'Execution'), items: execution },
        { id: 'reply', title: say('回复', 'Replies'), footer: say('疑似含密钥的回复一律先审后发。', 'A reply that looks like it holds a secret is always reviewed first.'), items: [
          { kind: 'choice', key: 'replyStyle', label: say('回复方式', 'Reply style'), value: settings.replyStyle, options: replyOptions(say) },
          { kind: 'choice', key: 'streamMode', label: say('流式更新', 'Streaming'), value: settings.streamMode, options: streamOptions(say) },
          { kind: 'text', key: 'replySignature', label: say('回复签名', 'Signature'), value: settings.replySignature, placeholder: say('不加签名', 'None') },
        ] },
        { id: 'triggers', title: say('触发', 'Triggers'), items: [
          { kind: 'text', key: 'contextMessages', label: say('附带的聊天记录', 'Chat history included'), value: String(settings.contextMessages), placeholder: '10' },
          { kind: 'toggle', key: 'triggerOnAtMe', label: say('被别人 @ 时拟草稿', 'Draft when mentioned'), on: settings.triggerOnAtMe, detail: say('这类回复一律先审后发', 'These replies are always reviewed first') },
          { kind: 'list', key: 'atMeAllowedSenders', label: say('谁 @ 我时触发', 'Mentions from'), values: settings.atMeAllowedSenders, placeholder: say('不限', 'Anyone') },
          { kind: 'toggle', key: 'triggerOnSelfMention', label: say('自己 @ 自己时触发', 'Trigger on self-mention'), on: settings.triggerOnSelfMention },
        ] },
      ],
    };
  }

  /** One of a chat's own values. An empty value goes back to the global one. */
  function setChatValue(chat: ConsoleChat, field: string, value: string | null, say: Say, following: ExecutorTarget): void {
    const patch = (next: ChatPolicyOverride) => store.patchChatPolicy(findChat(store, chat.chatKey), next);
    const text = (value ?? '').trim();
    const current = chat.override?.executor;
    switch (field) {
      case 'delivery': return patch({ delivery: text === 'draft' || text === 'auto' ? text : undefined });
      case 'replyStyle': return patch({ replyStyle: text === 'quote' || text === 'direct' || text === 'thread' ? text : undefined });
      case 'streamMode': return patch({ streamMode: text === 'off' || text === 'edit' || text === 'thread' ? text : undefined });
      case 'sessionStrategy': return patch({ sessionStrategy: sessionOptions(true).find(option => option.value === text)?.value });
      case 'triggerOnAtMe': case 'triggerOnSelfMention': return patch({ [field]: text === 'true' ? true : text === 'false' ? false : undefined });
      case 'customPrompt': case 'replySignature': return patch({ [field]: text ? (value ?? '') : undefined });
      case 'prefixes': case 'atMeAllowedSenders': {
        const list = parseListSetting(text);
        return patch({ [field]: list.length ? list : undefined });
      }
      case 'contextMessages': {
        if (!text) return patch({ contextMessages: undefined });
        const count = Number(text);
        if (!Number.isInteger(count) || count < 0 || count > CONTEXT_MAX) {
          throw host.error('LARK_TWIN_CONTEXT_INVALID', say(`填 0 到 ${CONTEXT_MAX} 的整数`, `Enter a whole number from 0 to ${CONTEXT_MAX}`), 400);
        }
        return patch({ contextMessages: count });
      }
      case 'executor': {
        const picked = parseExecutor(text);
        return patch({ executor: picked ? { ...picked, ...(current?.projectId ? { projectId: current.projectId } : {}) } : undefined });
      }
      case 'memberModel': {
        if (!current?.memberId) return;
        const { backendId, profileId, model } = parseExecutor(text) ?? {};
        return patch({ executor: {
          memberId: current.memberId, ...(backendId ? { backendId, profileId, model } : {}), ...(current.projectId ? { projectId: current.projectId } : {}),
        } });
      }
      case 'project': {
        if (!current && !text) return;
        const next = { ...(current ?? following), projectId: text || undefined };
        if (!next.projectId) delete next.projectId;
        return patch({ executor: Object.keys(next).length ? next : undefined });
      }
      default: throw host.error('LARK_TWIN_PAGE_KEY', say('未知的设置', 'Unknown setting'), 400);
    }
  }

  function routeSection(
    route: TriggerRoute,
    catalog: ExecutorCatalog,
    settings: TwinSettings,
    say: Say,
    options: { keyPrefix: string; inherited?: boolean; deleteAction?: { action: string; item: string; label: string } },
  ): PluginPageSection {
    const hash = routeHash(route.prefix);
    const chosen = defaultExecutor(route.executor, route.executor.memberId ? 'member' : 'agent', catalog);
    const projects = executionProjects(catalog, chosen);
    const member = catalog.members.find(item => item.id === chosen.memberId);
    const globalProject = catalog.projects.find(project => project.id === settings.projectId)?.name;
    const pickerProject = route.executor.projectId || projects[0]?.id;
    const items: PluginPageItem[] = [{
      kind: 'agent',
      key: `${options.keyPrefix}.${hash}.executor`,
      label: say('执行者', 'Runs on'),
      includeMembers: true,
      value: executorValue(route.executor),
      placeholder: say('选择成员或 Agent', 'Choose a member or Agent'),
      ...(pickerProject ? { projectId: pickerProject } : {}),
    }];
    if (!options.inherited && (!chosen.memberId || member?.scope === 'project')) {
      items.push({
        kind: 'choice',
        key: `${options.keyPrefix}.${hash}.project`,
        label: say('项目', 'Project'),
        value: route.executor.projectId ?? '',
        options: [{ value: '', label: `${say('跟随默认', 'Default')} · ${globalProject ?? say('默认项目', 'Default project')}` }, ...projectOptions(projects, '').slice(1)],
      });
    }
    if (options.deleteAction) {
      items.push({
        kind: 'buttons',
        buttons: [{
          action: options.deleteAction.action,
          item: options.deleteAction.item,
          label: options.deleteAction.label,
          destructive: true,
        }],
      });
    }
    return {
      id: `${options.keyPrefix}-${hash}`,
      title: options.inherited ? `${route.prefix} · ${say('跟随全局', 'Global')}` : route.prefix,
      items,
    };
  }

  async function routesPage(settings: TwinSettings, say: Say): Promise<PluginPage> {
    const catalog = await executorCatalog();
    const routes = store.getRoutes();
    return {
      title: say('触发路由', 'Trigger routes'),
      sections: [
        { id: 'add', items: [{ kind: 'text', key: 'routes.add', label: say('添加触发前缀', 'Add trigger prefix'), placeholder: '/dev' }] },
        ...routes.map(route => routeSection(route, catalog, settings, say, {
          keyPrefix: 'route',
          deleteAction: { action: 'route-delete', item: route.prefix, label: say('删除路由', 'Delete route') },
        })),
      ],
    };
  }

  async function chatRoutesPage(chat: ConsoleChat, settings: TwinSettings, say: Say): Promise<PluginPage> {
    const catalog = await executorCatalog();
    const ownRoutes = chat.override?.routes ?? [];
    const ownKeys = new Set(ownRoutes.map(route => routePrefixKey(route.prefix)));
    const inheritedRoutes = store.getRoutes().filter(route => !ownKeys.has(routePrefixKey(route.prefix)));
    return {
      title: `${chat.name} · ${say('触发路由', 'Trigger routes')}`,
      sections: [
        { id: 'add', items: [{ kind: 'text', key: 'chat-routes.add', label: say('添加本群触发前缀', 'Add chat trigger prefix'), placeholder: '/dev' }] },
        ...ownRoutes.map(route => routeSection(route, catalog, settings, say, {
          keyPrefix: 'chat-route',
          deleteAction: {
            action: 'chat-route-delete',
            item: JSON.stringify([chat.chatKey, route.prefix]),
            label: store.getRoutes().some(item => routePrefixKey(item.prefix) === routePrefixKey(route.prefix))
              ? say('恢复全局', 'Reset to global') : say('删除路由', 'Delete route'),
          },
        })),
        ...inheritedRoutes.map(route => routeSection(route, catalog, settings, say, { keyPrefix: 'chat-route', inherited: true })),
      ],
    };
  }

  function chatRoutesTarget(path: string | undefined, settings: TwinSettings): ConsoleChat | undefined {
    if (!path?.startsWith(CHAT_ROUTES)) return undefined;
    let key: string;
    try { key = decodeURIComponent(path.slice(CHAT_ROUTES.length)); } catch { return undefined; }
    return chats(settings).find(chat => chat.chatKey === key);
  }

  const gone = (say: Say) => host.error('LARK_TWIN_PAGE_GONE', say('这一页已不存在', 'This page is gone'), 404);

  return {
    async read({ locale, path }): Promise<PluginPage> {
      engine.reconcileMode();
      const say = sayer(locale);
      const settings = engine.settings();
      if (!path) return home(settings, say);
      if (path === CHATS) return chatsPage(settings, say);
      if (path === HISTORY) return historyPage(say);
      if (path === DEFAULTS) return defaultsPage(settings, say);
      if (path === ROUTES) return routesPage(settings, say);
      if (path.startsWith(DRAFT)) return draftPage(path.slice(DRAFT.length), say);
      const chatRoutes = chatRoutesTarget(path, settings);
      if (chatRoutes) return chatRoutesPage(chatRoutes, settings, say);
      const chat = chatAt(path, settings);
      if (chat) return chatPage(chat, settings, say);
      return { sections: [{ id: 'gone', items: [{ kind: 'row', id: 'gone', label: say('这一页已不存在', 'This page is gone') }] }] };
    },

    async set({ locale, path }, key, value) {
      const say = sayer(locale);
      if (path === ROUTES) {
        if (key === 'routes.add') {
          const checked = validateRoutePrefix(value ?? '');
          if (!checked.ok) throw host.error('LARK_TWIN_ROUTE_INVALID', say(checked.zh, checked.en), 400);
          const routes = store.getRoutes();
          if (routes.some(item => routePrefixKey(item.prefix) === routePrefixKey(checked.prefix))) {
            throw host.error('LARK_TWIN_ROUTE_DUPLICATE', say(`前缀 ${checked.prefix} 已存在`, `Prefix ${checked.prefix} already exists`), 400);
          }
          if (routes.length >= MAX_TRIGGER_ROUTES) {
            throw host.error('LARK_TWIN_ROUTE_LIMIT', say(`最多配置 ${MAX_TRIGGER_ROUTES} 条触发路由`, `At most ${MAX_TRIGGER_ROUTES} trigger routes are supported`), 400);
          }
          store.upsertRoute({ prefix: checked.prefix, executor: {} });
          await store.flush();
          return { message: say(`已添加路由 ${checked.prefix}`, `Added route ${checked.prefix}`) };
        }
        const match = /^route\.([a-f0-9]{12})\.(executor|project)$/.exec(key);
        if (!match) throw gone(say);
        const [, hash, field] = match;
        const target = store.getRoutes().find(item => routeHash(item.prefix) === hash);
        if (!target) throw gone(say);
        if (field === 'executor') {
          const picked = parseExecutor((value ?? '').trim());
          const nextExecutor: ExecutorTarget = picked
            ? { ...picked, ...(target.executor.projectId ? { projectId: target.executor.projectId } : {}) }
            : (target.executor.projectId ? { projectId: target.executor.projectId } : {});
          store.upsertRoute({ prefix: target.prefix, executor: nextExecutor });
        } else {
          const projectId = (value ?? '').trim() || undefined;
          const nextExecutor: ExecutorTarget = { ...target.executor, ...(projectId ? { projectId } : {}) };
          if (!projectId) delete nextExecutor.projectId;
          store.upsertRoute({ prefix: target.prefix, executor: nextExecutor });
        }
        await store.flush();
        return;
      }
      if (path?.startsWith(CHAT_ROUTES)) {
        const chat = chatRoutesTarget(path, engine.settings());
        if (!chat) throw gone(say);
        const currentOwn = [...(chat.override?.routes ?? [])];
        if (key === 'chat-routes.add') {
          const checked = validateRoutePrefix(value ?? '');
          if (!checked.ok) throw host.error('LARK_TWIN_ROUTE_INVALID', say(checked.zh, checked.en), 400);
          if (currentOwn.some(item => routePrefixKey(item.prefix) === routePrefixKey(checked.prefix))) {
            throw host.error('LARK_TWIN_ROUTE_DUPLICATE', say(`前缀 ${checked.prefix} 已存在`, `Prefix ${checked.prefix} already exists`), 400);
          }
          if (currentOwn.length >= MAX_TRIGGER_ROUTES) {
            throw host.error('LARK_TWIN_ROUTE_LIMIT', say(`最多配置 ${MAX_TRIGGER_ROUTES} 条触发路由`, `At most ${MAX_TRIGGER_ROUTES} trigger routes are supported`), 400);
          }
          store.patchChatPolicy(findChat(store, chat.chatKey), { routes: [...currentOwn, { prefix: checked.prefix, executor: {} }] });
          await store.flush();
          return { message: say(`已添加本群路由 ${checked.prefix}`, `Added chat route ${checked.prefix}`) };
        }
        const match = /^chat-route\.([a-f0-9]{12})\.(executor|project)$/.exec(key);
        if (!match) throw gone(say);
        const [, hash, field] = match;
        const allCandidates = [...currentOwn, ...store.getRoutes()];
        const found = allCandidates.find(item => routeHash(item.prefix) === hash);
        if (!found) throw gone(say);
        const prefixKey = routePrefixKey(found.prefix);
        const existingIndex = currentOwn.findIndex(item => routePrefixKey(item.prefix) === prefixKey);
        const base = existingIndex >= 0 ? currentOwn[existingIndex]! : { prefix: found.prefix, executor: { ...found.executor } };
        let nextExecutor: ExecutorTarget;
        if (field === 'executor') {
          const picked = parseExecutor((value ?? '').trim());
          nextExecutor = picked
            ? { ...picked, ...(base.executor.projectId ? { projectId: base.executor.projectId } : {}) }
            : (base.executor.projectId ? { projectId: base.executor.projectId } : {});
        } else {
          const projectId = (value ?? '').trim() || undefined;
          nextExecutor = { ...base.executor, ...(projectId ? { projectId } : {}) };
          if (!projectId) delete nextExecutor.projectId;
        }
        const updated: TriggerRoute = { prefix: base.prefix, executor: nextExecutor };
        if (existingIndex >= 0) currentOwn[existingIndex] = updated;
        else currentOwn.push(updated);
        store.patchChatPolicy(findChat(store, chat.chatKey), { routes: currentOwn });
        await store.flush();
        return;
      }
      if (path === CHATS && key === 'chats.add') {
        const rule = (value ?? '').trim();
        if (!rule) return;
        if (rule.length > 512) throw host.error('LARK_TWIN_CHAT_KEY_INVALID', say('群标识过长', 'The chat identifier is too long'), 400);
        const resolved = await engine.resolveChatForWatch(rule);
        if (!resolved.ok) throw host.error(resolved.code, say(resolved.zh, resolved.en), resolved.status);
        if (!chatWatchKeys(store, resolved.key).length) store.addAllowedChat(resolved.key);
        await store.flush();
        return { message: say(`已加入监听：${resolved.name}`, `Watching ${resolved.name}`) };
      }
      if (path?.startsWith(DRAFT) && key === 'draft.answer') {
        if (!(value ?? '').trim()) throw host.error('LARK_TWIN_EMPTY_DRAFT', say('回复不能为空', 'The reply cannot be empty'), 400);
        if (!engine.updateDraft(path.slice(DRAFT.length), value!)) throw host.error('LARK_TWIN_DRAFT_NOT_FOUND', say('草稿已处理或已过期', 'The draft was handled or expired'), 404);
        await store.flush();
        return;
      }
      const chat = chatAt(path, engine.settings());
      if (!chat || !key.startsWith('chat.')) throw gone(say);
      const field = key.slice('chat.'.length);
      if (field === 'watch') {
        if (value === 'true') {
          if (!chatWatchKeys(store, chat.chatKey).length) store.addAllowedChat(chat.chatKey);
        } else {
          store.removeAllowedChat(chatWatchKeys(store, chat.chatKey));
        }
      } else {
        const settings = engine.settings();
        setChatValue(chat, field, value, say, defaultExecutor(settings.executor, settings.executorType, await executorCatalog()));
      }
      await store.flush();
    },

    async run({ locale }, action, item) {
      const say = sayer(locale);
      if (action === 'refresh') {
        const [result] = await Promise.all([engine.probeNow(), listBackends(true)]);
        await engine.resolveUnknownChatNames(2_000).catch(() => undefined);
        if (result.error) throw host.error('LARK_TWIN_PROBE_FAILED', result.error, 422);
        return;
      }
      if (action === 'run-stop' && item) {
        engine.stopRun(item);
        return;
      }
      if (action === 'chat-reset' && item) {
        store.clearChatPolicy(findChat(store, item));
        await store.flush();
        return;
      }
      if (action === 'route-delete' && item) {
        store.removeRoute(item);
        await store.flush();
        return;
      }
      if (action === 'chat-route-delete' && item) {
        let chatKey: string;
        let prefix: string;
        try {
          [chatKey, prefix] = JSON.parse(item) as [string, string];
        } catch {
          return;
        }
        const chat = findChat(store, chatKey);
        const existing = store.getChatPolicy(chat)?.routes ?? [];
        const targetKey = routePrefixKey(prefix);
        const next = existing.filter(route => routePrefixKey(route.prefix) !== targetKey);
        store.patchChatPolicy(chat, { routes: next.length ? next : undefined });
        await store.flush();
        return;
      }
      if (action === 'import-web-cookie') {
        try {
          const creds = await engine.importWebCookie(host.secrets.get('webCookie') ?? '');
          await host.secrets.set('webCookie', null).catch(() => undefined);
          return { message: say(`已登录：${creds.account.name}`, `Signed in as ${creds.account.name}`) };
        } catch (error) {
          throw host.error('LARK_TWIN_WEB_COOKIE_INVALID', error instanceof Error ? error.message : String(error), 422);
        }
      }
      if (action === 'web-logout') {
        try {
          await engine.logoutWeb();
        } catch (error) {
          throw host.error('LARK_TWIN_WEB_LOGOUT_FAILED', error instanceof Error ? error.message : String(error), 500);
        }
        return;
      }
      if ((action === 'send-draft' || action === 'send-draft-plain' || action === 'discard-draft') && item) {
        const decision = action === 'send-draft' ? 'send' : action === 'send-draft-plain' ? 'send-plain' : 'discard';
        const result = await engine.decideDraft(item, decision);
        const message = say.zh ? result.message?.['zh-Hans'] : result.message?.en;
        return message ? { message } : undefined;
      }
    },
  };
}
