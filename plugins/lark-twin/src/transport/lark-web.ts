import type { LarkChatSummary, LarkUserMessage, SelfIdentity } from '../types.js';
import { TransportError, type LarkUserTransport, type ReplyAsUserInput, type ReplyAsUserResult } from './types.js';
import type { LarkWebCredentials } from './web/auth.js';
import { LarkProtocolClient, LarkProtocolError, type LarkAvailableChat, type LarkProtocolStatus } from './web/client.js';
import type { LarkChatInfo, LarkIncomingMessage } from './web/proto.js';

const MAX_CACHE_ENTRIES = 2000;
const BACKFILL_INTERVAL_MS = 30_000;
const DEEP_SEARCH_CACHE_TTL_MS = 60_000;

function toIsoTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const ms = ts < 1_000_000_000_000 ? ts * 1000 : ts;
  return new Date(ms).toISOString();
}

function toChatSummary(chat: LarkChatInfo): LarkChatSummary {
  const isP2p = chat.type === 1;
  const isTopic = chat.type === 3 || chat.chatMode === 2 || chat.chatMode === 3;
  return {
    chatId: chat.id,
    ...(chat.openChatId ? { openChatId: chat.openChatId } : {}),
    name: chat.name || chat.openChatId || chat.id,
    chatType: isP2p ? 'p2p' : 'group',
    chatMode: isP2p ? 'p2p' : isTopic ? 'topic' : 'group',
    external: false,
    ...(chat.avatarUrl ? { avatarUrl: chat.avatarUrl } : {}),
  };
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export interface WebPushSubscription {
  onMessage: (chat: LarkChatSummary, message: LarkUserMessage, isBackfill: boolean) => Promise<void>;
  onStatus?: (status: LarkProtocolStatus) => void;
  onChatsDiscovered?: (chats: LarkChatSummary[]) => void;
}

/**
 * Unofficial Feishu/Lark Web protocol transport.
 * Provides real-time WebSocket push, user-identity replies, and native in-thread replies.
 */
export class LarkWebTransport implements LarkUserTransport {
  readonly kind = 'lark-web';
  readonly supportsRemoveReaction = true;
  readonly supportsEditMessage = true;
  readonly supportsRecallMessage = true;
  private readonly client: LarkProtocolClient;
  private readonly chatCache = new Map<string, LarkChatInfo>();
  private readonly chatterCache = new Map<string, string>();
  private readonly backfillCursors = new Map<string, number>();
  private backfillTimer?: ReturnType<typeof setInterval>;
  private backfillInFlight = false;
  private lastBackfillAt = 0;
  private lastDeepScanAt = 0;
  private pushRunning = false;
  private wsStatus: LarkProtocolStatus = { state: 'reconnecting' };

  constructor(private readonly credentials: LarkWebCredentials) {
    this.client = new LarkProtocolClient({ credentials });
    if (credentials.account.userId && credentials.account.name) {
      this.chatterCache.set(credentials.account.userId, credentials.account.name);
    }
  }

  get accountId(): string {
    return this.credentials.userId;
  }

  get region(): LarkWebCredentials['region'] {
    return this.credentials.region;
  }

  status(): LarkProtocolStatus {
    return this.wsStatus;
  }

  async whoami(): Promise<SelfIdentity> {
    return {
      openId: this.credentials.userId,
      name: this.credentials.account.name || this.credentials.userId,
      brand: this.credentials.region,
      tokenStatus: this.wsStatus.state,
    };
  }

  private cacheChats(chats: readonly LarkAvailableChat[]): void {
    for (const chat of chats) {
      const prev = this.chatCache.get(chat.id);
      const mergedPos = Math.max(prev?.lastMessagePosition ?? 0, chat.lastMessagePosition);
      setBounded(this.chatCache, chat.id, { ...chat, lastMessagePosition: mergedPos });
    }
  }

  async listActiveChats(limit: number): Promise<LarkChatSummary[]> {
    const cap = Math.max(1, Math.floor(limit));
    const maxInboxPages = cap > 100 ? Math.min(5, Math.ceil(cap / 90)) : 1;
    const maxDonePages = cap > 100 ? 1 : 0;
    const chats: LarkAvailableChat[] = await this.client.listChats({
      maxInboxPages,
      maxDonePages,
      maxChats: cap,
      deadlineMs: 6_000,
    });
    this.cacheChats(chats);
    return chats.slice(0, cap).map(toChatSummary);
  }

  async searchChats(query: string): Promise<LarkChatSummary[]> {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return [];

    const collectMatches = (extra: readonly LarkAvailableChat[] = []): LarkChatSummary[] => {
      const byKey = new Map<string, LarkChatSummary>();
      for (const chat of [...extra.map(toChatSummary), ...[...this.chatCache.values()].map(toChatSummary)]) {
        if (!chat.name.toLowerCase().includes(keyword)) continue;
        const key = chat.openChatId || chat.chatId;
        if (!byKey.has(key)) byKey.set(key, chat);
      }
      return [...byKey.values()];
    };

    const hasExact = (list: readonly LarkChatSummary[]) =>
      list.some(chat => chat.name.trim().toLowerCase() === keyword);

    // 1. Check first page + memory cache first for instant response on active chats.
    const firstPage = await this.client.listChats({ maxInboxPages: 1, maxDonePages: 0, maxChats: 100 });
    this.cacheChats(firstPage);
    const quickMatches = collectMatches(firstPage);
    if (hasExact(quickMatches) || (quickMatches.length > 0 && Date.now() - this.lastDeepScanAt < DEEP_SEARCH_CACHE_TTL_MS)) {
      return quickMatches;
    }

    // 2. Paginate deeply through inbox (up to ~1000 chats) and completed/done box (up to ~300 chats),
    // stopping early as soon as an exact name match is discovered.
    const deep = await this.client.listChats({
      maxInboxPages: 10,
      maxDonePages: 3,
      maxChats: 1_300,
      deadlineMs: 7_500,
      stopWhen: pageChats => pageChats.some(chat => chat.name.trim().toLowerCase() === keyword),
    });
    this.cacheChats(deep);
    if (deep.length >= 200) this.lastDeepScanAt = Date.now();
    return collectMatches(deep);
  }

  async getChatInfo(chatId: string): Promise<LarkChatSummary | undefined> {
    const cached = this.chatCache.get(chatId)
      ?? [...this.chatCache.values()].find(item => item.openChatId === chatId);
    if (cached) return toChatSummary(cached);
    if (!/^\d+$/.test(chatId)) return undefined;
    try {
      const looked = await this.client.lookup([chatId], []);
      const found = looked.chats.get(chatId);
      if (!found) return undefined;
      setBounded(this.chatCache, found.id, found);
      return toChatSummary(found);
    } catch {
      return undefined;
    }
  }

  async listRecentMessages(
    chat: Pick<LarkChatSummary, 'chatId' | 'name' | 'chatType'>,
    limit: number,
    options?: { beforePosition?: number },
  ): Promise<LarkUserMessage[]> {
    let info = this.chatCache.get(chat.chatId);
    if (!info || (!options?.beforePosition && info.lastMessagePosition <= 0)) {
      const looked = await this.client.lookup([chat.chatId], []);
      const fresh = looked.chats.get(chat.chatId);
      if (fresh) {
        const mergedPos = Math.max(info?.lastMessagePosition ?? 0, fresh.lastMessagePosition);
        info = { ...fresh, lastMessagePosition: mergedPos };
        setBounded(this.chatCache, info.id, info);
      }
    }
    const endPos = Math.max(options?.beforePosition ?? 0, info?.lastMessagePosition ?? 0);
    if (endPos <= 0) return [];
    const raw = await this.client.history(chat.chatId, endPos, limit);
    await this.warmChatters(raw.map(item => item.fromId));
    const summary = info
      ? toChatSummary(info)
      : { ...chat, chatMode: chat.chatType === 'p2p' ? 'p2p' as const : 'group' as const, external: false };
    return raw.map(item => this.normalizeIncoming(item, summary));
  }

  async getMessageById(messageId: string): Promise<LarkUserMessage | undefined> {
    const id = messageId.trim();
    if (!/^\d+$/.test(id)) return undefined;
    const raw = (await this.client.pullMessagesByIds([id])).find(message => message.messageId === id);
    if (!raw?.chatId) return undefined;
    const [chat] = await Promise.all([
      this.resolveChat(raw.chatId, raw.chatType),
      this.warmChatters([raw.fromId]),
    ]);
    return this.normalizeIncoming(raw, toChatSummary(chat));
  }

  async replyAsUser(input: ReplyAsUserInput): Promise<ReplyAsUserResult> {
    const info = this.chatCache.get(input.chatId);
    const isTopicGroup = input.chatMode === 'topic'
      || (info ? (info.type === 3 || info.chatMode === 2 || info.chatMode === 3) : false);
    const style = input.forceQuote ? 'quote' : input.replyStyle ?? 'quote';
    const replyInExistingThread = !input.forceQuote && (input.inThread || isTopicGroup);
    const useDirect = !replyInExistingThread && style === 'direct';
    const useThread = replyInExistingThread || style === 'thread';
    const rootId = useDirect ? undefined : (input.rootMessageId || input.replyToMessageId);
    const parentId = useDirect ? undefined : (input.replyToMessageId || input.rootMessageId);
    try {
      const sent = await this.client.sendText({
        chatId: input.chatId,
        text: input.markdown,
        ...(input.cid ? { cid: input.cid } : {}),
        ...(rootId ? { rootId } : {}),
        ...(parentId ? { parentId } : {}),
        quote: Boolean(parentId && !useThread),
        threadChat: isTopicGroup,
      });
      return { messageId: sent.messageId };
    } catch (error) {
      const rejected = error instanceof LarkProtocolError && (
        error.code === 'LARK_GATEWAY_STATUS'
        || (error.code === 'LARK_GATEWAY_HTTP' && error.httpStatus !== undefined
          && error.httpStatus >= 400 && error.httpStatus < 500 && error.httpStatus !== 408)
      );
      const uncertain = !rejected;
      const authExpired = error instanceof LarkProtocolError && error.authExpired;
      throw new TransportError(error instanceof Error ? error.message : String(error), {
        hint: uncertain
          ? '网络或网关异常导致回执未知，请先去飞书群确认消息是否已发出'
          : authExpired
            ? '飞书网页会话可能已过期，请在「替身设置」重新扫码或导入 Cookie'
            : '飞书网关拒绝了本次请求（消息未被发出），请检查消息格式或群聊状态后重试',
        retryable: false,
        uncertain,
      });
    }
  }

  async editMessage(input: { chatId: string; messageId: string; markdown: string }): Promise<void> {
    await this.client.editText(input.messageId, input.markdown);
  }

  async recallMessage(input: { chatId: string; messageId: string }): Promise<void> {
    await this.client.recall(input.messageId);
  }

  async addReaction(messageId: string, emojiType: string): Promise<string | undefined> {
    await this.client.react(messageId, emojiType);
    return emojiType;
  }

  async removeReaction(messageId: string, reactionId: string): Promise<void> {
    if (!messageId || !reactionId) return;
    await this.client.unreact(messageId, reactionId);
  }

  startPush(sub: WebPushSubscription): void {
    if (this.pushRunning) return;
    this.pushRunning = true;
    this.lastBackfillAt = Date.now();

    void this.listActiveChats(100)
      .then(chats => {
        if (this.pushRunning) sub.onChatsDiscovered?.(chats);
      })
      .catch(() => undefined);

    this.client.start({
      onStatus: status => {
        this.wsStatus = status;
        sub.onStatus?.(status);
      },
      onLoopExit: () => {
        this.pushRunning = false;
        if (this.backfillTimer) {
          clearInterval(this.backfillTimer);
          this.backfillTimer = undefined;
        }
      },
      onMessage: async (raw, meta) => {
        if (!raw.messageId || !raw.chatId) return;
        const chatInfo = await this.resolveChat(raw.chatId, raw.chatType);
        if (raw.position > chatInfo.lastMessagePosition) {
          const updated = { ...chatInfo, lastMessagePosition: raw.position };
          setBounded(this.chatCache, updated.id, updated);
          const prevCursor = this.backfillCursors.get(updated.id) ?? 0;
          if (raw.position > prevCursor) this.backfillCursors.set(updated.id, raw.position);
        }
        await this.warmChatters([raw.fromId]);
        const summary = toChatSummary(this.chatCache.get(raw.chatId) ?? chatInfo);
        const normalized = this.normalizeIncoming(raw, summary);
        await sub.onMessage(summary, normalized, Boolean(meta?.backfill));
      },
    });

    this.backfillTimer = setInterval(() => {
      if (!this.pushRunning || this.backfillInFlight) return;
      this.backfillInFlight = true;
      const since = Math.max(0, this.lastBackfillAt - 5_000);
      const startedAt = Date.now();
      void this.client.syncRecent(since, this.backfillCursors, { backfill: true })
        .then(({ chats }) => {
          if (!this.pushRunning) return;
          this.lastBackfillAt = startedAt;
          for (const chat of chats) {
            const prev = this.chatCache.get(chat.id);
            setBounded(this.chatCache, chat.id, {
              ...chat,
              lastMessagePosition: Math.max(prev?.lastMessagePosition ?? 0, chat.lastMessagePosition),
            });
          }
          sub.onChatsDiscovered?.(chats.slice(0, 100).map(toChatSummary));
        })
        .catch(() => undefined)
        .finally(() => { this.backfillInFlight = false; });
    }, BACKFILL_INTERVAL_MS);
    this.backfillTimer.unref?.();
  }

  stopPush(): void {
    this.pushRunning = false;
    if (this.backfillTimer) {
      clearInterval(this.backfillTimer);
      this.backfillTimer = undefined;
    }
    this.client.stop();
  }

  private async resolveChat(chatId: string, fallbackType: number): Promise<LarkChatInfo> {
    const cached = this.chatCache.get(chatId);
    if (cached) return cached;
    const looked = await this.client.lookup([chatId], []);
    const found = looked.chats.get(chatId);
    if (found) {
      setBounded(this.chatCache, chatId, found);
      return found;
    }
    const synthetic: LarkChatInfo = {
      id: chatId,
      name: chatId,
      type: fallbackType || 2,
      chatMode: 1,
      userCount: 0,
      memberCount: 0,
      lastMessagePosition: 0,
      avatarUrl: '',
    };
    setBounded(this.chatCache, chatId, synthetic);
    return synthetic;
  }

  private async warmChatters(ids: string[]): Promise<void> {
    const missing = [...new Set(ids.filter(id => id && !this.chatterCache.has(id)))];
    if (!missing.length) return;
    const looked = await this.client.lookup([], missing);
    for (const [id, chatter] of looked.chatters) {
      setBounded(this.chatterCache, id, chatter.name || id);
    }
  }

  private normalizeIncoming(raw: LarkIncomingMessage, chat: LarkChatSummary): LarkUserMessage {
    const senderName = this.chatterCache.get(raw.fromId) || raw.fromId;
    // Feishu Web sets `threadId === messageId` on every top-level message in a normal group.
    const inThread = Boolean(raw.rootId || (raw.threadId && raw.threadId !== raw.messageId) || chat.chatMode === 'topic');
    return {
      messageId: raw.messageId,
      chatId: chat.chatId,
      chatType: chat.chatType,
      chatName: chat.name,
      msgType: raw.type === 2 ? 'post' : raw.type === 4 ? 'text' : String(raw.type),
      text: raw.content,
      createTime: toIsoTime(raw.createTime),
      position: raw.position,
      ...(raw.cid ? { cid: raw.cid } : {}),
      ...(raw.threadId ? { threadId: raw.threadId } : {}),
      ...(raw.rootId ? { rootMessageId: raw.rootId } : {}),
      ...(raw.parentId ? { parentMessageId: raw.parentId } : {}),
      atMe: raw.atMe || raw.atUserIds.includes(this.accountId),
      atUserIds: [...new Set(raw.atUserIds)],
      inThread,
      deleted: raw.status === 2,
      sender: {
        id: raw.fromId,
        name: senderName,
        senderType: raw.fromType === 2 ? 'bot' : 'user',
      },
    };
  }
}
