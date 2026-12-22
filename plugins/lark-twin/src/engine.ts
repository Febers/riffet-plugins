import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { PluginApprovalResult } from '@riffet/contracts';
import type { DeviceFlow, PluginAgentRunProgress, PluginAgentRunResult, PluginAgentTarget, PluginHost } from '@riffet/plugin-api';
import { composeAgentPrompt, hasPromptContext } from './context.js';
import { formatOutboundReply, isChatAllowed, isSelfEmittedMessage, resolveDeliveryDecision, scanSensitiveContent } from './guard.js';
import type { TwinStore } from './store.js';
import { LarkWebTransport } from './transport/lark-web.js';
import { TransportError, type LarkUserTransport } from './transport/types.js';
import {
  clearWebCredentials,
  importCookieString,
  loadWebCredentials,
  QrLoginSession,
  saveWebCredentials,
  type LarkWebAccount,
  type LarkWebCredentials,
} from './transport/web/auth.js';
import type { LarkProtocolStatus } from './transport/web/client.js';
import { generateRequestCid } from './transport/web/proto.js';
import { resolveEffectiveChatPolicy } from './policy.js';
import { ThreadProgressDelivery, isThreadUnsupported } from './thread-progress.js';
import { StreamingReply } from './streaming.js';
import { parseSelfTrigger, resolveMemberRoute } from './trigger.js';
import {
  findTriggerRoute,
  resolveTwinSettings,
  type ChatPolicy,
  type DeliveryMode,
  type LarkChatSummary,
  type LarkUserMessage,
  type PendingDraft,
  type ReplyStyle,
  type SelfIdentity,
  type TriggerRoute,
  type TwinSettings,
  type WebRegion,
} from './types.js';

const REACTION_RECEIVED = 'Typing';
const REACTION_DONE = 'DONE';
const REACTION_FAILED = 'CrossMark';
const CHAT_COOLDOWN_MS = 3_000;
const DRAFT_TTL_MS = 30 * 60_000;
const MAX_APPROVAL_BODY_CHARS = 3_600;
const MODE_RECONCILE_MS = 2_000;
const QR_FLOW_TTL_MS = 3 * 60_000;
/** The longest single wait `host.agents.run` allows. A run still going after it is awaited again under the same commandId. */
const AGENT_WAIT_MS = 15 * 60_000;
/** Past this the run is no longer awaited and the turn fails; the reply, if any, stays in its conversation. */
const AGENT_MAX_WAIT_MS = 60 * 60_000;
/** Failure notices stay in the Inbox this long. */
const FAILURE_NOTICE_TTL_MS = 3 * 24 * 60 * 60_000;
const FAILURE_PREFIX = 'failure-';
const CHAT_NAME_RETRY_COOLDOWN_MS = 60_000;

export interface WebAuthState {
  loggedIn: boolean;
  region?: WebRegion;
  regionMismatch?: boolean;
  account?: LarkWebAccount;
  wsStatus?: LarkProtocolStatus;
  savedAt?: number;
}

export interface EngineStats {
  running: boolean;
  self?: SelfIdentity;
  lastTickAt?: string;
  lastError?: string;
  watchedChats: number;
  activeRuns: number;
  hostAgentsAvailable: boolean;
  webAuth: WebAuthState;
}

export interface ActiveRun {
  id: string;
  chatId: string;
  chatName: string;
  triggerMessageId: string;
  executorLabel: string;
  startedAt: string;
  status: string;
  activeTool?: string;
  sessionId?: string;
  answerPreview: string;
  abort(): void;
}

interface RunningTurn {
  view: ActiveRun;
  owner: string;
  binding: string;
  saveBinding: boolean;
}

interface ResolvedExecutor {
  target: PluginAgentTarget;
  label: string;
  mainSessionId?: string;
}

interface Turn {
  chat: LarkChatSummary;
  message: LarkUserMessage;
  recentMessages?: LarkUserMessage[];
  prompt: string;
  override?: DeliveryMode;
  triggeredByAtMe: boolean;
  matchedRoute?: TriggerRoute;
  policy: ChatPolicy;
  accountId: string;
  region: WebRegion;
  binding: string;
}

export class TwinEngine {
  private readonly reactionHandles = new Map<string, string>();
  private readonly lastChatTriggerAt = new Map<string, number>();
  private readonly running = new Map<string, RunningTurn>();
  private readonly sessionTails = new Map<string, Promise<void>>();
  private readonly tasks = new Set<Promise<void>>();

  activeRuns(): ActiveRun[] {
    return Array.from(this.running.values(), ({ view }) => ({ ...view }));
  }

  stopRun(id: string): boolean {
    const record = this.running.get(id);
    if (!record) return false;
    record.view.abort();
    return true;
  }

  private readonly decidingDrafts = new Set<string>();
  private readonly failedChatNameLookups = new Map<string, number>();
  private webCredentialsFile = '';
  private webCredentials?: LarkWebCredentials;
  private webTransport?: LarkWebTransport;
  private webStatus?: LarkProtocolStatus;
  private webLastSyncAt?: string;
  private webStartedAt = 0;
  private activeWebKey?: string;
  private lastWebRegion?: WebRegion;
  private authEpoch = 0;
  private authQueue: Promise<void> = Promise.resolve();
  private reconcileTimer?: ReturnType<typeof setInterval>;
  private started = false;
  private invalidateTimer?: ReturnType<typeof setTimeout>;
  private lastViewConfig = '';

  // Batch streaming updates and store mutations into one query refresh per window.
  invalidateState(): void {
    if (!this.host.views || this.invalidateTimer) return;
    this.invalidateTimer = setTimeout(() => {
      this.invalidateTimer = undefined;
      try {
        this.host.views?.invalidate('state');
      } catch (error) {
        this.host.logger?.warn(`lark-twin view refresh failed: ${String(error)}`);
      }
    }, 200);
    this.invalidateTimer.unref?.();
  }

  constructor(
    private readonly host: PluginHost,
    private readonly store: TwinStore,
    private readonly customTransport?: LarkUserTransport,
  ) {
    this.store.onStateChange = () => this.invalidateState();
  }

  async init(stateDir: string): Promise<void> {
    this.webCredentialsFile = join(stateDir, 'web-credentials.json');
    this.webCredentials = await loadWebCredentials(this.webCredentialsFile);
    const rawSettings = resolveTwinSettings(this.host.settings());
    this.lastWebRegion = rawSettings.webRegion;
    this.store.seedChatRules(rawSettings.allowedChats, rawSettings.autoSendChats, rawSettings.draftOverrideChats);
    void this.resolveUnknownChatNames().catch(() => undefined);
  }

  settings(): TwinSettings {
    const base = resolveTwinSettings(this.host.settings());
    return {
      ...base,
      allowedChats: this.store.allowedChats(),
      autoSendChats: this.store.autoSendChats(),
      draftOverrideChats: this.store.draftOverrideChats(),
    };
  }

  /** Top-N recent chat IDs (both native ID and openChatId) used by `listenScope === 'recent'`. */
  recentChatIds(limit = this.settings().recentChatLimit): Set<string> {
    const out = new Set<string>();
    for (const chat of this.store.recentChats().slice(0, limit)) {
      if (chat.chatId) out.add(chat.chatId);
      if (chat.openChatId) out.add(chat.openChatId);
    }
    return out;
  }

  private matchingWebCredentials(region = this.settings().webRegion): LarkWebCredentials | undefined {
    if (!this.webCredentials) return undefined;
    return this.webCredentials.region === region ? this.webCredentials : undefined;
  }

  webAuthState(): WebAuthState {
    if (!this.webCredentials) return { loggedIn: false };
    const mismatch = this.webCredentials.region !== this.settings().webRegion;
    return {
      loggedIn: !mismatch,
      region: this.webCredentials.region,
      ...(mismatch ? { regionMismatch: true } : {}),
      account: this.webCredentials.account,
      wsStatus: mismatch ? undefined : this.webStatus,
      savedAt: this.webCredentials.savedAt,
    };
  }

  private ensureWebTransport(requiredRegion = this.settings().webRegion): LarkWebTransport {
    const creds = this.matchingWebCredentials(requiredRegion);
    if (!creds) {
      throw new TransportError(
        this.webCredentials
          ? `当前网页凭证属于 ${this.webCredentials.region} 站点，请重新登录 ${requiredRegion} 站点`
          : '尚未登录飞书网页版',
        {
          hint: '可在插件页扫码登录或导入网页版 Cookie。',
          retryable: false,
        },
      );
    }
    const key = `${creds.region}:${creds.userId}:${creds.savedAt}`;
    if (!this.webTransport || this.activeWebKey !== key) {
      this.webTransport?.stopPush();
      this.webTransport = new LarkWebTransport(creds);
      this.activeWebKey = key;
    }
    return this.webTransport;
  }

  transport(webRegion?: WebRegion): LarkUserTransport {
    if (this.customTransport) return this.customTransport;
    return this.ensureWebTransport(webRegion ?? this.settings().webRegion);
  }

  stats(): EngineStats {
    const settings = this.settings();
    const creds = this.matchingWebCredentials(settings.webRegion);
    const ws = this.webStatus;
    const connected = Boolean(this.started && settings.enabled && creds && ws?.state === 'connected');
    const lastError = !creds
      ? (this.webCredentials
        ? `已切换站点为 ${settings.webRegion}，请重新扫码或导入 Cookie`
        : '尚未登录飞书网页版（请扫码或导入 Cookie）')
      : ws?.state === 'expired'
        ? (ws.error || '飞书网页会话已失效，请重新扫码登录')
        : ws?.state === 'reconnecting' && ws.error
          ? `飞书网页长连接重连中：${ws.error}`
          : undefined;
    return {
      running: connected,
      ...(creds ? {
        self: {
          openId: creds.userId,
          name: creds.account.name || creds.userId,
          brand: creds.region,
          tokenStatus: ws?.state ?? 'idle',
        },
      } : {}),
      ...(this.webLastSyncAt ? { lastTickAt: this.webLastSyncAt } : {}),
      ...(lastError ? { lastError } : {}),
      watchedChats: settings.listenScope === 'recent'
        ? Math.min(this.store.recentChats().length, settings.recentChatLimit)
        : settings.allowedChats.length,
      activeRuns: this.running.size,
      hostAgentsAvailable: Boolean(this.host.agents),
      webAuth: this.webAuthState(),
    };
  }

  start(): void {
    this.started = true;
    this.rehydrateApprovals();
    this.reconcileMode();
    if (!this.reconcileTimer) {
      this.reconcileTimer = setInterval(() => this.reconcileMode(), MODE_RECONCILE_MS);
      this.reconcileTimer.unref?.();
    }
  }

  async stop(): Promise<void> {
    this.started = false;
    this.authEpoch += 1;
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = undefined;
    }
    this.webTransport?.stopPush();
    for (const { view } of this.running.values()) view.abort();
    await Promise.allSettled(this.tasks);
    await this.store.flush();
    if (this.invalidateTimer) clearTimeout(this.invalidateTimer);
    this.invalidateTimer = undefined;
  }

  reconcileMode(): void {
    if (!this.started) return;
    const settings = this.settings();

    if (this.host.views) {
      const config = JSON.stringify([settings, this.webStatus, this.webCredentials?.userId]);
      if (config !== this.lastViewConfig) {
        this.lastViewConfig = config;
        this.invalidateState();
      }
    }

    if (this.lastWebRegion && this.lastWebRegion !== settings.webRegion) {
      this.lastWebRegion = settings.webRegion;
      this.authEpoch += 1;
      this.webTransport?.stopPush();
      this.webTransport = undefined;
      this.activeWebKey = undefined;
      this.webStatus = undefined;
    }

    const creds = this.matchingWebCredentials(settings.webRegion);
    if (!settings.enabled || !creds) {
      this.webTransport?.stopPush();
      return;
    }

    const transport = this.ensureWebTransport(settings.webRegion);
    this.startWebPush(transport);
  }

  private startWebPush(transport: LarkWebTransport): void {
    if (!this.webStartedAt) this.webStartedAt = Date.now();
    const expectedAccount = transport.accountId;
    const expectedRegion = transport.region;
    transport.startPush({
      onChatsDiscovered: chats => {
        if (this.webTransport !== transport) return;
        this.store.setRecentChats(chats);
        this.webLastSyncAt = new Date().toISOString();
      },
      onStatus: status => {
        if (this.webTransport !== transport) return;
        this.webStatus = status;
        this.invalidateState();
        if (status.state === 'connected') {
          this.webLastSyncAt = new Date().toISOString();
          this.host.logger?.info(`lark-twin web socket connected as ${this.webCredentials?.account.name ?? ''}`);
          if (this.store.recentChats().length < 150) {
            void transport.listActiveChats(200).then(chats => {
              if (this.webTransport === transport) this.store.setRecentChats(chats);
            }).catch(() => undefined);
          }
        } else if (status.error) {
          this.host.logger?.warn(`lark-twin web socket ${status.state}: ${status.error}`);
        }
      },
      onMessage: async (chat, msg, isBackfill) => {
        if (this.webTransport !== transport) return;
        await this.handleWebPushMessage(chat, msg, isBackfill, expectedAccount, expectedRegion);
      },
    });
  }

  async resolveUnknownChatNames(budgetMs = 4_000): Promise<void> {
    const settings = this.settings();
    if (!this.customTransport && !this.matchingWebCredentials(settings.webRegion)) {
      return;
    }
    const now = Date.now();
    const ids = [...new Set([...settings.allowedChats, ...settings.autoSendChats, ...settings.draftOverrideChats])]
      .filter(id => {
        if (!(id.startsWith('oc_') || /^\d{8,}$/.test(id))) return false;
        if (this.store.chatName(id)) return false;
        const failedAt = this.failedChatNameLookups.get(id);
        return failedAt === undefined || now - failedAt >= CHAT_NAME_RETRY_COOLDOWN_MS;
      });
    if (!ids.length) return;

    let transport: LarkUserTransport;
    try {
      transport = this.transport();
    } catch {
      return;
    }
    const getInfo = transport.getChatInfo?.bind(transport);
    if (!getInfo) return;

    const work = Promise.all(ids.slice(0, 8).map(async id => {
      const info = await getInfo(id).catch(() => undefined);
      if (info?.name) {
        this.failedChatNameLookups.delete(id);
        this.store.rememberChat(info);
      } else {
        this.failedChatNameLookups.set(id, Date.now());
      }
    }));
    await Promise.race([work, new Promise(resolve => setTimeout(resolve, budgetMs))]);
  }

  async probeNow(): Promise<{ self?: SelfIdentity; chats: LarkChatSummary[]; error?: string }> {
    this.reconcileMode();
    const settings = this.settings();
    if (!this.customTransport && !this.matchingWebCredentials(settings.webRegion)) {
      return { chats: [], error: '尚未登录飞书网页版，请先扫码或导入 Cookie' };
    }
    try {
      const transport = this.transport(settings.webRegion);
      const [self, chats] = await Promise.all([transport.whoami(), transport.listActiveChats(200)]);
      this.store.setRecentChats(chats, { replace: true });
      this.webLastSyncAt = new Date().toISOString();
      return { self, chats };
    } catch (error) {
      return { chats: [], error: error instanceof Error ? error.message : String(error) };
    }
  }

  async resolveChatForWatch(rawInput: string): Promise<
    | { ok: true; key: string; name: string; chat?: LarkChatSummary }
    | { ok: false; status: number; code: string; zh: string; en: string }
  > {
    const query = rawInput.trim();
    if (!query) {
      return { ok: false, status: 400, code: 'LARK_TWIN_CHAT_KEY_INVALID', zh: '请输入群名称或群 ID', en: 'Enter a chat name or chat ID' };
    }
    if (query === '*') return { ok: true, key: '*', name: '*' };

    const isId = query.startsWith('oc_') || /^\d{8,}$/.test(query);
    const findInList = (list: readonly LarkChatSummary[]) =>
      list.find(chat => chat.chatId === query || chat.openChatId === query);

    if (isId) {
      const cached = findInList(this.store.recentChats());
      if (cached) {
        return { ok: true, chat: cached, key: cached.openChatId || cached.chatId, name: cached.name };
      }
      let transport: LarkUserTransport;
      try {
        transport = this.transport();
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return { ok: false, status: 400, code: 'LARK_TWIN_NOT_READY', zh: msg, en: msg };
      }
      const info = await transport.getChatInfo?.(query).catch(() => undefined)
        ?? findInList(await transport.listActiveChats(100).catch(() => [] as LarkChatSummary[]));
      if (!info) {
        return {
          ok: false,
          status: 404,
          code: 'LARK_TWIN_CHAT_NOT_FOUND',
          zh: `未找到群聊「${query}」，请确认你已在该群中且群 ID 正确`,
          en: `Chat "${query}" was not found. Make sure you are in this chat and the ID is valid.`,
        };
      }
      this.store.rememberChat(info);
      return { ok: true, chat: info, key: info.openChatId || info.chatId, name: info.name };
    }

    let transport: LarkUserTransport;
    try {
      transport = this.transport();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { ok: false, status: 400, code: 'LARK_TWIN_NOT_READY', zh: msg, en: msg };
    }

    const lower = query.toLowerCase();
    let searched: LarkChatSummary[];
    try {
      searched = transport.searchChats
        ? await transport.searchChats(query)
        : (await transport.listActiveChats(100)).filter(chat => chat.name.toLowerCase().includes(lower));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { ok: false, status: 502, code: 'LARK_TWIN_CHAT_SEARCH_FAILED', zh: `查找群聊失败：${msg}`, en: `Failed to search chats: ${msg}` };
    }

    const byKey = new Map<string, LarkChatSummary>();
    for (const chat of [...searched, ...this.store.recentChats().filter(c => c.name.toLowerCase().includes(lower))]) {
      const key = chat.openChatId || chat.chatId;
      if (!byKey.has(key)) byKey.set(key, chat);
    }
    const matches = [...byKey.values()];
    if (!matches.length) {
      return {
        ok: false,
        status: 404,
        code: 'LARK_TWIN_CHAT_NOT_FOUND',
        zh: `未找到包含「${query}」的群聊，请核对名称或输入群 ID`,
        en: `No chat matching "${query}" was found. Check the name or enter a chat ID.`,
      };
    }

    const exact = matches.filter(chat => chat.name.trim().toLowerCase() === lower);
    if (exact.length === 1 || matches.length === 1) {
      const target = exact.length === 1 ? exact[0]! : matches[0]!;
      this.store.rememberChat(target);
      return { ok: true, chat: target, key: target.openChatId || target.chatId, name: target.name };
    }

    const pool = exact.length > 1 ? exact : matches;
    const zhNames = pool.slice(0, 5).map(chat => chat.name).join('、') + (pool.length > 5 ? ' 等' : '');
    const enNames = pool.slice(0, 5).map(chat => chat.name).join(', ') + (pool.length > 5 ? ', ...' : '');
    return {
      ok: false,
      status: 400,
      code: 'LARK_TWIN_CHAT_AMBIGUOUS',
      zh: `匹配到多个群聊（${zhNames}），请输入完整群名或群 ID`,
      en: `Multiple chats matched (${enNames}). Enter the full chat name or chat ID.`,
    };
  }

  private enqueueAuth<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.authQueue.then(fn, fn);
    this.authQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  async startWebQrLogin(): Promise<DeviceFlow> {
    const region = this.settings().webRegion;
    const flowEpoch = ++this.authEpoch;
    const session = await QrLoginSession.create({ region });
    return {
      kind: 'device-flow',
      qrText: session.qrContent,
      intervalMs: 2_000,
      expiresAt: Date.now() + QR_FLOW_TTL_MS,
      poll: async () => {
        if (flowEpoch !== this.authEpoch || this.settings().webRegion !== region) {
          session.cancel();
          return { kind: 'failed', message: '登录流程已被新操作替代，请重试' };
        }
        try {
          const res = await session.poll();
          if (res.state === 'success') {
            const creds = await session.finish();
            const applied = await this.enqueueAuth(async () => {
              if (flowEpoch !== this.authEpoch || this.settings().webRegion !== region) return false;
              await this.applyWebCredentialsLocked(creds);
              return true;
            });
            return applied ? { kind: 'done' } : { kind: 'failed', message: '登录流程已过期，请重试' };
          }
          if (res.state === 'expired' || res.state === 'failed') {
            return { kind: 'failed', message: res.message };
          }
          return { kind: 'pending' };
        } catch (error) {
          return { kind: 'failed', message: error instanceof Error ? error.message : String(error) };
        }
      },
    } as DeviceFlow;
  }

  async importWebCookie(cookie: string): Promise<LarkWebCredentials> {
    const trimmed = cookie.trim();
    if (!trimmed) {
      throw new Error('缺少网页版 Cookie。');
    }
    const region = this.settings().webRegion;
    const flowEpoch = ++this.authEpoch;
    const creds = await importCookieString({ cookie: trimmed, region });
    await this.enqueueAuth(async () => {
      if (flowEpoch !== this.authEpoch || this.settings().webRegion !== region) {
        throw new Error('登录状态已被其他操作更新，请重试');
      }
      await this.applyWebCredentialsLocked(creds);
    });
    return creds;
  }

  async logoutWeb(): Promise<void> {
    this.authEpoch += 1;
    await this.enqueueAuth(async () => {
      this.webTransport?.stopPush();
      this.webTransport = undefined;
      this.activeWebKey = undefined;
      this.webStatus = undefined;
      this.webStartedAt = 0;
      if (this.webCredentialsFile) {
        await clearWebCredentials(this.webCredentialsFile);
      }
      this.webCredentials = undefined;
      this.invalidateState();
      await this.host.secrets.set('webCookie', null).catch(() => undefined);
    });
  }

  private async applyWebCredentialsLocked(creds: LarkWebCredentials): Promise<void> {
    if (this.webCredentialsFile) {
      await saveWebCredentials(this.webCredentialsFile, creds);
    }
    this.webCredentials = creds;
    this.invalidateState();
    this.webStatus = { state: 'reconnecting' };
    this.webStartedAt = Date.now();
    this.webTransport?.stopPush();
    this.webTransport = undefined;
    this.activeWebKey = undefined;
    this.reconcileMode();
    try {
      const transport = this.ensureWebTransport(creds.region);
      const chats = await transport.listActiveChats(200);
      this.store.setRecentChats(chats, { replace: true });
      this.webLastSyncAt = new Date().toISOString();
      await this.resolveUnknownChatNames(1_500);
    } catch {
      /* WS loop will retry */
    }
  }

  private async assertAccountMatches(expectedAccountId: string | undefined, expectedRegion?: WebRegion): Promise<LarkUserTransport> {
    if (!expectedAccountId) {
      throw new TransportError('该草稿缺少发送账号绑定（历史版本残留），请丢弃后重新触发', { retryable: false });
    }
    if (this.customTransport) {
      if ((await this.customTransport.whoami()).openId !== expectedAccountId) throw new TransportError('发送账号已切换');
      return this.customTransport;
    }
    const region = expectedRegion ?? this.settings().webRegion;
    const creds = this.matchingWebCredentials(region);
    if (!creds) {
      throw new TransportError('飞书网页版未登录或站点已切换，已阻止发送', { retryable: false });
    }
    if (creds.userId !== expectedAccountId) {
      throw new TransportError(`当前登录账号（${creds.account.name}）与触发该任务的账号不一致，已阻止跨账号发送`, {
        retryable: false,
      });
    }
    return this.ensureWebTransport(region);
  }

  private rehydrateApprovals(): void {
    for (const draft of this.store.listDrafts()) {
      this.publishDraftApproval(draft);
    }
  }

  private async handleWebPushMessage(
    chat: LarkChatSummary,
    msg: LarkUserMessage,
    isBackfill: boolean,
    accountId: string,
    webRegion: WebRegion,
  ): Promise<void> {
    const settings = this.settings();
    if (!this.started || !settings.enabled) return;
    const creds = this.matchingWebCredentials(webRegion);
    if (!creds || creds.userId !== accountId) return;

    const isNew = this.store.markSeen(msg.messageId);
    if (!isNew || msg.deleted) return;

    if (msg.createTime) {
      const ts = Date.parse(msg.createTime);
      if (Number.isFinite(ts) && ts < this.webStartedAt - (isBackfill ? 0 : 60_000)) return;
    }

    this.webLastSyncAt = new Date().toISOString();
    await this.handleIncoming(chat, msg, accountId, undefined, webRegion);
  }

  private async handleIncoming(
    chat: LarkChatSummary,
    message: LarkUserMessage,
    accountId: string,
    recentMessages?: LarkUserMessage[],
    region: WebRegion = this.settings().webRegion,
  ): Promise<void> {
    const settings = this.settings();
    chat = this.store.resolveChatIdentity(chat);
    if (!settings.enabled || settings.webRegion !== region || message.chatId !== chat.chatId ||
        !isChatAllowed(chat, settings, this.recentChatIds(), id => this.store.chatName(id))) return;
    const policy = resolveEffectiveChatPolicy(chat, settings, this.store);
    const triggeredByAtMe = message.sender.id !== accountId;
    if (isSelfEmittedMessage(message, this.store.sentIds(), triggeredByAtMe ? '' : policy.replySignature, this.store.sentCids())) return;
    if (triggeredByAtMe) {
      const sender = message.sender;
      if (!policy.triggerOnAtMe || chat.chatType !== 'group' || message.atMe !== true) return;
      if (!sender.id || sender.senderType !== 'user' || sender.isAgent) return;
      if (policy.atMeAllowedSenders.length && !policy.atMeAllowedSenders.some(id => id === sender.id || id === sender.name)) return;
    }
    const effectivePrefixes = [...policy.prefixes, ...policy.routes.map(route => route.prefix)];
    const parsed = triggeredByAtMe ? { prefix: '', prompt: message.text.trim(), override: undefined }
      : parseSelfTrigger(message, effectivePrefixes, accountId, policy.triggerOnSelfMention);
    if (!parsed || (triggeredByAtMe && !parsed.prompt)) return;

    const matchedRoute = !triggeredByAtMe && parsed.prefix ? findTriggerRoute(parsed.prefix, policy.routes) : undefined;
    const effectivePolicy: ChatPolicy = matchedRoute
      ? {
        ...policy,
        executor: { ...(policy.executor.projectId ? { projectId: policy.executor.projectId } : {}), ...matchedRoute.executor },
        executorType: matchedRoute.executor.memberId ? 'member' : matchedRoute.executor.backendId ? 'agent' : policy.executorType,
      }
      : policy;

    const owner = JSON.stringify([region, accountId, chat.chatId]);
    const address = effectivePolicy.sessionStrategy === 'per-chat' ? 'chat' : (message.rootMessageId || message.threadId || message.messageId);
    const binding = `${accountId}:${chat.chatId}:${address}`;
    const control = triggeredByAtMe ? '' : parsed.prompt.toLowerCase();
    if (control === '/stop' || control === '/new') {
      for (const run of this.running.values()) {
        if (run.owner !== owner) continue;
        if (control === '/stop') run.view.abort();
        else if (run.binding === binding) run.saveBinding = false;
      }
      if (control === '/new') {
        if (matchedRoute) {
          const resolved = await this.resolveExecutionTarget(effectivePolicy, chat).catch(() => undefined);
          if (resolved) {
            const identity = [resolved.target.memberId, resolved.target.backendId, resolved.target.profileId, resolved.target.model, resolved.target.projectId];
            this.store.deleteThreadSession(`${binding}:executor:${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`);
          } else {
            this.store.deleteThreadSessionBindings(binding);
          }
        } else {
          this.store.deleteThreadSessionBindings(binding);
        }
      }
      await this.markReactionDone(message.messageId, accountId, region);
      return;
    }

    const now = Date.now();
    if (control !== '/status' && now - (this.lastChatTriggerAt.get(owner) ?? 0) < CHAT_COOLDOWN_MS) return;
    if (control !== '/status') {
      for (const [key, at] of this.lastChatTriggerAt) {
        if (now - at < CHAT_COOLDOWN_MS) break;
        this.lastChatTriggerAt.delete(key);
      }
      this.lastChatTriggerAt.set(owner, now);
    }
    const turn: Turn = {
      chat, message, accountId, region, recentMessages, policy: effectivePolicy, binding, triggeredByAtMe,
      ...(matchedRoute ? { matchedRoute } : {}), ...parsed,
    };
    const task = this.executeTrigger(turn, owner, control === '/status', now);
    this.tasks.add(task);
    void task.finally(() => this.tasks.delete(task)).catch(error => this.host.logger?.warn(String(error)));
  }

  private async resolveExecutionTarget(policy: ChatPolicy, chat: LarkChatSummary, routedMemberId?: string): Promise<ResolvedExecutor> {
    const agents = this.host.agents;
    if (!agents) throw new Error('当前 Riffet 核心尚未启用 host.agents');
    const executor = policy.executor;
    const title = `飞书替身 · ${chat.name}`.slice(0, 80);
    const memberId = routedMemberId || executor.memberId;
    if (memberId || policy.executorType === 'member') {
      const members = agents.listMembers();
      const chosen = memberId ? members.find(member => member.id === memberId) : members[0];
      if (!chosen) throw new Error('配置的团队成员不可用');
      const overrides = routedMemberId && routedMemberId !== executor.memberId ? {} : executor;
      let projectId = chosen.scope === 'project' ? executor.projectId : undefined;
      if (chosen.scope === 'project' && chosen.projectIds?.length && !chosen.projectIds.includes(projectId ?? '')) {
        projectId = agents.listProjects().find(project => chosen.projectIds!.includes(project.id))?.id;
        if (!projectId) throw new Error('成员绑定的项目不可用');
      }
      const target: PluginAgentTarget = {
        ...overrides, memberId: chosen.id, title,
        projectId,
      };
      return { target, label: `成员「${chosen.name}」`, mainSessionId: chosen.mainSessionId };
    }
    const backends = (await agents.listBackends()).filter(item => item.available);
    const projects = agents.listProjects();
    const backend = executor.backendId ? backends.find(b => b.id === executor.backendId) : backends[0];
    const project = executor.projectId ? projects.find(p => p.id === executor.projectId) : projects[0];
    if (!backend || !project) throw new Error('配置的 Agent 或项目不可用');
    const target: PluginAgentTarget = { ...executor, backendId: backend.id, projectId: project.id, title };
    return { target, label: `${backend.label}${executor.model ? ` (${executor.model})` : ''} · ${project.name}`, mainSessionId: undefined };
  }

  private async readPromptContext(turn: Turn, transport: LarkUserTransport) {
    const { message, chat, policy } = turn;
    const history = turn.recentMessages ?? await transport.listRecentMessages(chat, Math.max(15, policy.contextMessages + 5),
      { beforePosition: message.position || undefined }).catch(() => [message]);
    const recentMessages = history.filter(item => item.chatId === chat.chatId);
    let quotedMessage;
    if (message.parentMessageId && message.parentMessageId !== message.messageId) {
      const parent = recentMessages.find(item => item.messageId === message.parentMessageId)
        ?? await transport.getMessageById?.(message.parentMessageId).catch(() => undefined);
      if (parent?.messageId === message.parentMessageId && parent.chatId === chat.chatId) quotedMessage = parent;
    }
    return { recentMessages, quotedMessage, triggerMessageId: message.messageId, limit: policy.contextMessages };
  }

  private queueDraft(turn: Turn, answer: string, policy: ChatPolicy, executorLabel: string, reason?: string,
    sessionId?: string, runId?: string, uncertain = false, style?: ReplyStyle): void {
    const { chat, message, region, accountId } = turn;
    const inThread = style ? style === 'thread' : message.inThread || chat.chatMode === 'topic';
    const draft: PendingDraft = {
      id: `draft-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
      chatId: chat.chatId, chatName: chat.name, chatType: chat.chatType, chatMode: chat.chatMode,
      triggerMessageId: message.messageId, rootMessageId: message.rootMessageId || (inThread ? message.messageId : undefined),
      triggerPrompt: turn.prompt || turn.message.text, inThread, replyStyle: style ?? policy.replyStyle, webRegion: region,
      accountId, outboundCid: generateRequestCid(), executorLabel, sessionId, runId, answer, signature: policy.replySignature,
      reason, uncertain, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + DRAFT_TTL_MS).toISOString(),
    };
    this.store.saveDraft(draft);
    this.publishDraftApproval(draft);
  }

  private async acquireSession(key: string, signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    for (;;) {
      const previous = this.sessionTails.get(key);
      if (!previous) break;
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        void previous.then(() => { signal.removeEventListener('abort', abort); resolve(); });
      });
      signal.throwIfAborted();
    }
    let release!: () => void;
    const tail = new Promise<void>(resolve => { release = resolve; });
    this.sessionTails.set(key, tail);
    return () => {
      this.sessionTails.delete(key);
      release();
    };
  }

  private async runAgent(
    turn: Turn, record: RunningTurn, resolved: ResolvedExecutor, routed: boolean, prompt: string,
    signal: AbortSignal, report: (progress: PluginAgentRunProgress) => void,
  ): Promise<PluginAgentRunResult & { late: boolean }> {
    const agents = this.host.agents;
    if (!agents) throw new Error('当前 Riffet 核心尚未启用 host.agents');
    const target = resolved.target;
    const identity = [target.memberId, target.backendId, target.profileId, target.model, target.projectId];
    const key = `${turn.binding}:executor:${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`;
    const main = turn.policy.sessionStrategy === 'member-main' ? resolved.mainSessionId : undefined;
    const reuse = !main && turn.policy.sessionStrategy !== 'fresh';
    const release = reuse || main ? await this.acquireSession(main || key, signal) : undefined;
    let accepting = true;
    let receivedProgress = false;
    let observedSession: string | undefined;
    const startedAt = Date.now();
    let late = false;
    try {
      signal.throwIfAborted();
      const legacy = reuse && !routed && !this.store.getChatPolicy(turn.chat)?.executor;
      const saved = reuse ? this.store.getThreadSession(key) || (legacy ? this.store.getThreadSession(turn.binding) : undefined) : undefined;
      const submit = (sessionId?: string, suffix = '') => agents.run({
        target: { ...target, ...(sessionId ? { sessionId } : {}) }, prompt, signal,
        commandId: `lark-twin:${turn.message.messageId}${suffix}`,
        timeoutMs: AGENT_WAIT_MS,
        onProgress: progress => {
          if (!accepting || signal.aborted) return;
          receivedProgress = true;
          observedSession = progress.sessionId;
          report(progress);
        },
      });
      const run = async (sessionId?: string, suffix = '') => {
        for (let attempt = sessionId;;) {
          try {
            return await submit(attempt, suffix);
          } catch (error) {
            const code = (error as { code?: string } | null)?.code;
            attempt = observedSession ?? attempt;
            if (code !== 'PLUGIN_AGENT_TIMEOUT' || signal.aborted || !attempt) throw error;
            if (Date.now() - startedAt >= AGENT_MAX_WAIT_MS) {
              throw new Error(`Agent 运行超过 ${Math.round(AGENT_MAX_WAIT_MS / 60_000)} 分钟仍未结束，已停止等待`);
            }
            late = true;
          }
        }
      };
      record.view.status = 'running';
      this.invalidateState();
      let result;
      try {
        result = await run(main || saved);
      } catch (error) {
        const code = (error as { code?: string } | null)?.code ?? '';
        if (signal.aborted || receivedProgress || !['SESSION_NOT_FOUND', 'SESSION_ARCHIVED', 'SESSION_DELETED'].includes(code)) throw error;
        if (main) return this.runAgent(turn, record, { ...resolved, mainSessionId: undefined }, routed, prompt, signal, report);
        if (!saved) throw error;
        this.store.deleteThreadSession(key);
        if (legacy) this.store.deleteThreadSession(turn.binding);
        result = await run(undefined, ':fresh');
      }
      signal.throwIfAborted();
      if (reuse && result.status === 'completed' && result.sessionId && record.saveBinding) {
        this.store.setThreadSession(key, result.sessionId);
        if (legacy) this.store.deleteThreadSession(turn.binding);
      }
      return { ...result, late };
    } finally {
      accepting = false;
      release?.();
    }
  }

  private async executeTrigger(turn: Turn, owner: string, statusOnly: boolean, startedAt: number): Promise<void> {
    const { chat, message, policy, accountId, region } = turn;
    const controller = new AbortController();
    const { signal } = controller;
    const id = message.messageId;
    const view: ActiveRun = {
      id, chatId: chat.chatId, chatName: chat.name, triggerMessageId: id, executorLabel: '飞书替身',
      startedAt: new Date().toISOString(), status: 'starting', answerPreview: '',
      abort: () => {
        view.status = 'stopping';
        controller.abort();
        this.invalidateState();
      },
    };
    const record = { view, owner, binding: turn.binding, saveBinding: true };
    this.running.set(id, record);
    this.invalidateState();
    let stream: StreamingReply | undefined;
    let thread: ThreadProgressDelivery | undefined;
    let threadDraftReason: string | undefined;
    let blockedThreadAnswer = '';
    let finalStyle: ReplyStyle | undefined;
    let answer = '';
    let sessionId: string | undefined;
    let runId: string | undefined;
    let sentId = '';
    let drafted = false;
    let lateReason: string | undefined;
    const liveDelivery = (text: string) => {
      const settings = this.settings();
      const current = resolveEffectiveChatPolicy(chat, settings, this.store);
      const decision = resolveDeliveryDecision({ chat, settings, delivery: current.delivery,
        triggeredByAtMe: turn.triggeredByAtMe, override: statusOnly ? undefined : turn.override,
        answer: formatOutboundReply(text, current.replySignature) });
      if (!settings.enabled || settings.webRegion !== region ||
          !isChatAllowed(chat, settings, this.recentChatIds(), rule => this.store.chatName(rule))) {
        return { current, mode: 'draft' as const, reason: decision.forcedByGuard || '监听范围或站点已变更，转入草稿审核' };
      }
      return { current, mode: decision.mode, reason: decision.forcedByGuard };
    };
    const audit = (mode: 'error' | 'auto' | 'forced-auto', preview: string) => this.store.recordAudit({
      at: new Date().toISOString(), chatId: chat.chatId, chatName: chat.name, triggerMessageId: id,
      sentMessageId: sentId, executorLabel: view.executorLabel, sessionId, mode,
      preview: scanSensitiveContent(preview).length ? '内容含疑似敏感凭据' : preview.slice(0, 120),
    });
    const enqueue = (body: string, reason?: string, uncertain = false) => {
      drafted = true;
      this.queueDraft(turn, body, liveDelivery(body).current, view.executorLabel, reason, sessionId, runId, uncertain, finalStyle);
    };
    const bound = () => this.assertAccountMatches(accountId, region);
    const send = async (transport: LarkUserTransport, text: string, current: ChatPolicy, key = '', style?: ReplyStyle) => {
      signal.throwIfAborted();
      const deliveryKey = style === 'quote' ? key + '-quote' : key;
      const cid = generateRequestCid(JSON.stringify([owner, id, deliveryKey]));
      this.store.markSentCid(cid);
      const inThread = style ? style === 'thread' : message.inThread || chat.chatMode === 'topic';
      const sent = await transport.replyAsUser({
        chatId: chat.chatId, replyToMessageId: id, rootMessageId: message.rootMessageId || (inThread ? id : undefined),
        inThread, replyStyle: style ?? current.replyStyle, chatMode: chat.chatMode, markdown: text,
        ...(style === 'quote' ? { forceQuote: true } : {}),
        idempotencyKey: `twin-${id.slice(-30)}${deliveryKey}`, cid,
      });
      if (sent.messageId) this.store.markSent(sent.messageId);
      return sent.messageId;
    };
    const checkStream = (text: string) => {
      const live = liveDelivery(text);
      if (live.mode !== 'auto' || live.current.streamMode !== 'edit') stream?.block(live.reason || '群聊投递策略已变更，转入草稿审核');
      if (signal.aborted || !stream?.canPublish) throw new TransportError('流式投递已停止', { uncertain: false });
      return live.current;
    };
    const startThread = () => {
      const live = liveDelivery('');
      if (policy.streamMode !== 'thread' || live.current.streamMode !== 'thread' || live.mode !== 'auto') return;
      thread = new ThreadProgressDelivery({
        startedAt,
        sendProgress: async (text, style, index) => {
          const transport = await bound();
          const current = liveDelivery(text);
          if (current.mode !== 'auto' || current.current.streamMode !== 'thread') {
            threadDraftReason ??= current.reason || '群聊投递策略已变更，转入草稿审核';
          }
          if (!thread?.canPublish || threadDraftReason) throw new TransportError('话题进度已停止', { uncertain: false });
          return send(transport, text, current.current, `-p${index}`, style);
        },
      });
    };
    const cancelStream = () => { void stream?.cancel(); void thread?.cancel(); };
    signal.addEventListener('abort', cancelStream, { once: true });
    try {
      const transport = await bound();
      signal.throwIfAborted();
      const agents = this.host.agents;
      const route = !turn.triggeredByAtMe && !turn.matchedRoute && !statusOnly && turn.prompt.startsWith('@')
        ? resolveMemberRoute(turn.prompt, agents?.listMembers() ?? []) : { prompt: turn.prompt };
      if (statusOnly) {
        const configured = policy.executor;
        const target = await this.resolveExecutionTarget(policy, chat).catch(() => undefined);
        const label = target?.label ?? configured.memberId ?? configured.backendId ?? '未配置';
        const count = [...this.running.values()].filter(run => run.owner === owner && run !== record).length;
        const streaming = policy.delivery !== 'auto' ? '关闭'
          : policy.streamMode === 'thread' ? '话题进度'
          : policy.streamMode === 'edit' && transport.supportsEditMessage ? '原地编辑' : '关闭';
        answer = [`通道：web`, `执行者：${label}`, `发送模式：${policy.delivery === 'auto' ? '直发' : '草稿'}`,
          `流式更新：${streaming}`, `上下文：${policy.contextMessages} 条`, `活跃任务：${count}`].join('\n');
      } else {
        const receive = async () => {
          startThread();
          if (transport.supportsRemoveReaction) await this.addReaction(id, REACTION_RECEIVED, accountId, region).catch(() => undefined);
        };
        if (route.prompt) await receive();
        const context = await this.readPromptContext(turn, transport);
        signal.throwIfAborted();
        if (!route.prompt) {
          if (!hasPromptContext(context)) {
            if (this.lastChatTriggerAt.get(owner) === startedAt) this.lastChatTriggerAt.delete(owner);
            return;
          }
          await receive();
        }
        const resolved = await this.resolveExecutionTarget(policy, chat, route.memberId);
        view.executorLabel = resolved.label;
        this.invalidateState();
        signal.throwIfAborted();
        const composed = composeAgentPrompt({ ...context, prompt: route.prompt, triggeredByAtMe: turn.triggeredByAtMe,
          chatName: chat.name, chatType: chat.chatType, customPrompt: policy.customPrompt });
        const live = liveDelivery('');
        if (policy.streamMode === 'edit' && live.current.streamMode === 'edit' && live.mode === 'auto' &&
            transport.supportsEditMessage && transport.editMessage && !scanSensitiveContent(composed).length) {
          stream = new StreamingReply({
            send: async text => {
              const currentTransport = await bound();
              return send(currentTransport, text, checkStream(text));
            },
            resend: async text => {
              const currentTransport = await bound();
              return send(currentTransport, text, checkStream(text), '-final');
            },
            edit: async (messageId, markdown, cleanup) => {
              const currentTransport = await bound();
              if (!cleanup) checkStream(markdown);
              if (!currentTransport.editMessage) throw new Error('当前通道不可编辑消息');
              await currentTransport.editMessage({ chatId: chat.chatId, messageId, markdown });
            },
            recall: transport.supportsRecallMessage && transport.recallMessage ? async messageId => {
              const currentTransport = await bound();
              if (!currentTransport.recallMessage) throw new Error('当前通道不可撤回消息');
              await currentTransport.recallMessage({ chatId: chat.chatId, messageId });
            } : undefined,
          });
        }
        const result = await this.runAgent(turn, record, resolved, Boolean(route.memberId || turn.matchedRoute), composed, signal, p => {
          view.status = p.status;
          view.activeTool = p.activeTool;
          view.answerPreview = scanSensitiveContent(p.answer).length ? '疑似敏感凭据，已隐藏预览' : p.answer.slice(0, 160);
          view.sessionId = p.sessionId;
          this.invalidateState();
          sessionId = p.sessionId;
          runId = p.runId;
          stream?.update(p.answer);
          if (thread && !threadDraftReason) {
            const live = liveDelivery(p.answer);
            if (live.mode !== 'auto' || live.current.streamMode !== 'thread') {
              threadDraftReason = live.reason || '群聊投递策略已变更，转入草稿审核';
              blockedThreadAnswer = p.answer;
              void thread.cancel();
            } else {
              thread.update(p.activeTool, p.stepCount);
            }
          }
        });
        sessionId = result.sessionId;
        runId = result.runId;
        answer = result.answer.trim();
        if (result.status !== 'completed' || !answer) throw new Error(result.error || `Agent 未完成有效回复（${result.status}）`);
        if (result.late && !thread) lateReason = `回复用时超过 ${Math.round(AGENT_WAIT_MS / 60_000)} 分钟，转入草稿审核`;
      }

      signal.throwIfAborted();
      finalStyle = await thread?.finish();
      signal.throwIfAborted();
      let live = liveDelivery(answer);
      if (stream) {
        if (live.mode !== 'auto' || live.current.streamMode !== 'edit') stream.block(live.reason || '群聊投递策略已变更，转入草稿审核');
        else if (lateReason) stream.block(lateReason);
        const outcome = await stream.finish(formatOutboundReply(answer, live.current.replySignature));
        if ('messageId' in outcome) sentId = outcome.messageId || '';
        if (outcome.status === 'blocked') {
          const reason = [outcome.reason, outcome.cleanupError].filter(Boolean).join('。');
          if (outcome.cleanupError) await audit('error', reason);
          enqueue(answer, reason, Boolean(outcome.cleanupError));
          return;
        }
        if ('auditWarning' in outcome && outcome.auditWarning) await audit('error', outcome.auditWarning);
        if (outcome.status === 'failed') {
          enqueue(answer, outcome.reason, outcome.uncertain);
          throw new Error(outcome.reason);
        }
        if (outcome.status === 'cancelled') {
          if (outcome.cleanupError) throw new Error(outcome.cleanupError);
          signal.throwIfAborted();
          return;
        }
      }
      if (!sentId) {
        const sendFinal = async (style?: ReplyStyle) => {
          const currentTransport = await bound();
          signal.throwIfAborted();
          live = liveDelivery(answer);
          if (thread && live.current.streamMode !== 'thread') threadDraftReason ??= '群聊投递策略已变更，转入草稿审核';
          if (live.mode === 'draft' || threadDraftReason || lateReason) {
            enqueue(answer, live.reason ?? threadDraftReason ?? lateReason);
            return false;
          }
          sentId = await send(currentTransport, formatOutboundReply(answer, live.current.replySignature), live.current, '', style);
          return true;
        };
        if (live.mode === 'draft' || threadDraftReason || lateReason) { enqueue(answer, live.reason ?? threadDraftReason ?? lateReason); return; }
        try {
          if (!await sendFinal(finalStyle)) return;
        } catch (error) {
          const usedThread = finalStyle ? finalStyle === 'thread'
            : live.current.replyStyle === 'thread' || message.inThread || chat.chatMode === 'topic';
          if (!thread || !usedThread || !isThreadUnsupported(error)) throw error;
          finalStyle = 'quote';
          if (!await sendFinal('quote')) return;
        }
      }
      await audit(turn.override === 'auto' ? 'forced-auto' : 'auto', formatOutboundReply(answer, live.current.replySignature));
      await this.markReactionDone(id, accountId, region);
    } catch (error) {
      await thread?.cancel();
      const cleanup = await stream?.cancel();
      if (cleanup && 'messageId' in cleanup) sentId = cleanup.messageId || '';
      const cleanupError = cleanup && 'cleanupError' in cleanup ? cleanup.cleanupError : undefined;
      if (cleanup?.status === 'blocked' && (answer || cleanup.answer)) {
        enqueue(answer || cleanup.answer, [cleanup.reason, cleanupError].filter(Boolean).join('。'), Boolean(cleanupError));
      }
      if (threadDraftReason && (answer || blockedThreadAnswer) && !signal.aborted) {
        enqueue(answer || blockedThreadAnswer, threadDraftReason);
      }
      if (!signal.aborted || cleanupError) {
        const reason = cleanupError || (error instanceof Error ? error.message : String(error));
        await audit('error', reason);
        this.host.logger?.warn(`lark-twin trigger failed (${id}): ${scanSensitiveContent(reason).length ? '疑似敏感凭据' : reason}`);
        if (!drafted) this.publishFailure(turn, view.executorLabel, reason, sessionId);
      }
      if (signal.aborted) await this.markReactionDone(id, accountId, region);
      else await this.markReactionFailed(id, accountId, region);
    } finally {
      signal.removeEventListener('abort', cancelStream);
      this.running.delete(id);
      this.invalidateState();
    }
  }

  private publishFailure(turn: Turn, executorLabel: string, reason: string, sessionId?: string): void {
    const { chat } = turn;
    const prompt = turn.prompt || turn.message.text;
    const body = [
      `**目标聊天**：${chat.name}（${chat.chatType === 'group' ? '群聊' : '私聊'}）`,
      ...(executorLabel ? [`**执行者**：${executorLabel}`] : []),
      ...(prompt ? [`**触发指令**：${prompt.slice(0, 160)}`] : []),
      `**原因**：${scanSensitiveContent(reason).length ? '内容含疑似敏感凭据' : reason.slice(0, 600)}`,
    ].join('\n');
    try {
      this.host.approvals?.request({
        id: `${FAILURE_PREFIX}${turn.message.messageId}`.slice(0, 128),
        title: `「${chat.name}」的回复没有完成`.slice(0, 180),
        body,
        actions: [{ id: 'dismiss', label: '关闭', tone: 'neutral' }],
        expiresAt: new Date(Date.now() + FAILURE_NOTICE_TTL_MS).toISOString(),
        ...(sessionId ? { sessionId } : {}),
      });
    } catch (error) {
      this.host.logger?.warn(`failed to publish failure notice: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private publishDraftApproval(draft: PendingDraft, refresh = false): void {
    const header = [
      `**目标聊天**：${draft.chatName}（${draft.chatType === 'group' ? '群聊' : '私聊'}）`,
      `**执行者**：${draft.executorLabel}`,
      `**触发指令**：${draft.triggerPrompt.slice(0, 160)}`,
      ...(draft.reason ? [`**拦截原因**：${draft.reason}`] : []),
      ...(draft.uncertain ? ['**发送状态**：请先到飞书核对已有消息，再关闭草稿'] : []),
      '',
      '---',
      '',
    ].join('\n');

    const previewBudget = Math.max(400, MAX_APPROVAL_BODY_CHARS - header.length - 40);
    const preview = draft.answer.length > previewBudget
      ? `${draft.answer.slice(0, previewBudget)}\n\n…（此处仅显示预览，发送时使用完整正文）`
      : draft.answer;

    try {
      if (refresh) this.host.approvals?.withdraw(draft.id);
      this.host.approvals?.request({
        id: draft.id,
        title: `以本人身份发送到「${draft.chatName}」`.slice(0, 180),
        body: `${header}${preview}`,
        actions: draft.uncertain
          ? [{ id: 'discard', label: '确认并关闭草稿', tone: 'danger' }]
          : [
              { id: 'send', label: draft.signature ? '带签名发送' : '以本人身份发送', tone: 'primary' },
              ...(draft.signature ? [{ id: 'send-plain', label: '无签名发送', tone: 'neutral' as const }] : []),
              { id: 'discard', label: '丢弃', tone: 'danger' },
            ],
        expiresAt: draft.expiresAt,
        ...(draft.sessionId ? { sessionId: draft.sessionId } : {}),
      });
    } catch (error) {
      this.host.logger?.warn(`failed to publish draft approval: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  updateDraft(id: string, answer: string): PendingDraft | undefined {
    if (this.decidingDrafts.has(id)) throw this.host.error('LARK_TWIN_DRAFT_BUSY', '草稿正在处理中', 409);
    if (this.store.getDraft(id)?.uncertain) throw this.host.error('LARK_TWIN_SEND_UNCERTAIN', '上次发送回执未知', 409);
    const updated = this.store.updateDraftAnswer(id, answer);
    if (updated) this.publishDraftApproval(updated, true);
    return updated;
  }

  async decideDraft(id: string, actionId: string, options?: { editedAnswer?: string }): Promise<PluginApprovalResult> {
    if (this.decidingDrafts.has(id)) {
      return { message: { 'zh-Hans': '草稿正在处理中', en: 'Draft is already being processed' } };
    }
    if (id.startsWith(FAILURE_PREFIX)) {
      this.host.approvals?.withdraw(id);
      return { message: { 'zh-Hans': '已关闭', en: 'Dismissed' } };
    }
    this.decidingDrafts.add(id);
    try {
      let draft = this.store.getDraft(id);
      if (!draft) {
        return { message: { 'zh-Hans': '草稿已过期或已处理', en: 'Draft already handled or expired' } };
      }

      if (actionId === 'discard') {
        this.store.deleteDraft(id);
        this.host.approvals?.withdraw(id);
        if (draft.accountId) {
          await this.clearReaction(draft.triggerMessageId, draft.accountId, draft.webRegion).catch(() => undefined);
        }
        return { message: { 'zh-Hans': '已丢弃草稿', en: 'Draft discarded' } };
      }

      if (draft.uncertain) {
        throw this.host.error(
          'LARK_TWIN_SEND_UNCERTAIN',
          '上次发送回执未知，请在飞书核实后关闭草稿。',
          409,
        );
      }

      if (actionId !== 'send' && actionId !== 'send-plain') throw this.host.error('LARK_TWIN_INVALID_ACTION', '未知的草稿操作', 400);
      if (!(options?.editedAnswer ?? draft.answer).trim()) throw this.host.error('LARK_TWIN_EMPTY_DRAFT', '请填写草稿正文', 400);
      if (options?.editedAnswer !== undefined) {
        draft = this.store.updateDraftAnswer(id, options.editedAnswer)!;
        this.publishDraftApproval(draft, true);
      }
      let transport: LarkUserTransport;
      try {
        transport = await this.assertAccountMatches(draft.accountId, draft.webRegion);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw this.host.error('LARK_TWIN_ACCOUNT_MISMATCH', detail, 409);
      }

      const outboundCid = draft.outboundCid || generateRequestCid();
      if (!draft.outboundCid) {
        draft.outboundCid = outboundCid;
        this.store.saveDraft(draft);
      }
      this.store.markSentCid(outboundCid);
      await this.store.flush();

      const text = actionId === 'send-plain' ? draft.answer.trim() : formatOutboundReply(draft.answer, draft.signature);
      try {
        const sent = await transport.replyAsUser({
          chatId: draft.chatId,
          replyToMessageId: draft.triggerMessageId,
          ...(draft.rootMessageId ? { rootMessageId: draft.rootMessageId } : {}),
          inThread: draft.inThread,
          ...(!draft.inThread && draft.replyStyle === 'quote' ? { forceQuote: true } : {}),
          replyStyle: draft.replyStyle ?? this.settings().replyStyle,
          ...(draft.chatMode ? { chatMode: draft.chatMode } : {}),
          markdown: text,
          idempotencyKey: `twin-${draft.triggerMessageId.slice(-24)}-${actionId}`,
          cid: outboundCid,
        });
        if (sent.messageId) this.store.markSent(sent.messageId);
        await this.store.recordAudit({
          at: new Date().toISOString(),
          chatId: draft.chatId,
          chatName: draft.chatName,
          triggerMessageId: draft.triggerMessageId,
          sentMessageId: sent.messageId,
          executorLabel: draft.executorLabel,
          sessionId: draft.sessionId,
          mode: actionId === 'send-plain' ? 'draft-plain' : 'draft-approved',
          preview: scanSensitiveContent(text).length ? '含疑似敏感凭据的人工审批回复' : text.slice(0, 120),
        });
        this.store.deleteDraft(id);
        this.host.approvals?.withdraw(id);
        await this.markReactionDone(draft.triggerMessageId, draft.accountId, draft.webRegion).catch(() => undefined);
        return {
          message: actionId === 'send-plain'
            ? { 'zh-Hans': '已以本人身份无签名发送', en: 'Sent as yourself without signature' }
            : { 'zh-Hans': '已以本人身份发送', en: 'Sent as yourself' },
        };
      } catch (error) {
        if (error instanceof TransportError && error.options.uncertain) {
          draft.uncertain = true;
          this.store.saveDraft(draft);
          this.publishDraftApproval(draft, true);
        }
        const detail = error instanceof TransportError && error.options.hint
          ? `${error.message}（${error.options.hint}）`
          : error instanceof Error ? error.message : String(error);
        throw this.host.error('LARK_TWIN_SEND_FAILED', detail, 422);
      }
    } finally {
      this.decidingDrafts.delete(id);
    }
  }

  private async addReaction(messageId: string, emoji: string, accountId?: string, webRegion?: WebRegion): Promise<void> {
    if (!messageId || !accountId) return;
    const transport = await this.assertAccountMatches(accountId, webRegion);
    const reactionId = await transport.addReaction(messageId, emoji);
    if (reactionId) {
      this.reactionHandles.set(messageId, reactionId);
      if (this.reactionHandles.size > 500) {
        const oldest = this.reactionHandles.keys().next().value;
        if (oldest) this.reactionHandles.delete(oldest);
      }
    }
  }

  private async clearReaction(messageId: string, accountId?: string, webRegion?: WebRegion): Promise<void> {
    const reactionId = this.reactionHandles.get(messageId);
    if (!reactionId || !accountId) return;
    this.reactionHandles.delete(messageId);
    const transport = await this.assertAccountMatches(accountId, webRegion);
    if (transport.supportsRemoveReaction) {
      await transport.removeReaction(messageId, reactionId);
    }
  }

  private async markReactionDone(messageId: string, accountId?: string, webRegion?: WebRegion): Promise<void> {
    await this.clearReaction(messageId, accountId, webRegion).catch(() => undefined);
    await this.addReaction(messageId, REACTION_DONE, accountId, webRegion).catch(() => undefined);
  }

  private async markReactionFailed(messageId: string, accountId?: string, webRegion?: WebRegion): Promise<void> {
    await this.clearReaction(messageId, accountId, webRegion).catch(() => undefined);
    await this.addReaction(messageId, REACTION_FAILED, accountId, webRegion).catch(() => undefined);
  }
}
