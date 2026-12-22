import { CookieJar, fetchWithRegionJar, WEB_USER_AGENT, type FetchLike, type LarkWebCredentials } from './auth.js';
import {
  decodeBatchCopyMessages,
  decodeChatsResponse,
  decodeChattersResponse,
  decodeEditMessageResponse,
  decodeFeedCardsPage,
  decodeFrame,
  decodePacket,
  decodePullMessagesByIdsResponse,
  decodePullMessagesByPositionsResponse,
  decodePullSidsResponse,
  decodePushMessages,
  decodePutMessageResponse,
  decodePutReactionResponse,
  decodeRecallMessageResponse,
  encodeAckPacket,
  encodeEditMessageRequest,
  encodeHeartbeatPacket,
  encodePacket,
  encodePullChatsRequest,
  encodePullChattersRequest,
  encodePullFeedCardsRequest,
  encodePullMessagesByIdsRequest,
  encodePullMessagesByPositionsRequest,
  encodePullSidsRequest,
  encodePutMessageRequest,
  encodeDeleteReactionRequest,
  encodePutReactionRequest,
  encodeRecallMessageRequest,
  generateAccessKey,
  generateLongRequestId,
  generateRequestId,
  type LarkChatInfo,
  type LarkChatterInfo,
  type LarkIncomingMessage,
} from './proto.js';
import { getRegion } from './region.js';
import { SimpleWebSocket, WS_CLOSED, WS_OPEN } from './ws.js';

export interface LarkProtocolStatus {
  state: 'connected' | 'reconnecting' | 'expired';
  error?: string;
}

export interface LarkAvailableChat extends LarkChatInfo {
  updateTime: number;
}

export interface LarkProtocolClientHandlers {
  onMessage(message: LarkIncomingMessage, meta?: { backfill?: boolean }): void | Promise<void>;
  onStatus(status: LarkProtocolStatus): void;
  onLoopExit?: () => void;
}

export class LarkProtocolError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    readonly authExpired = false,
    readonly httpStatus?: number,
  ) {
    super(message);
    this.name = 'LarkProtocolError';
  }
}

const CMD_PUT_MESSAGE = 5;
const CMD_PUSH_MESSAGES = 6;
const CMD_PULL_MESSAGES = 8;
// Feishu Web worklets publish separate messages.* gateway RPCs alongside im.v1 native commands.
// 9|messages.DeleteMessageRequest|messages.DeleteMessageResponse
const CMD_RECALL_MESSAGE = 9;
const CMD_PUT_REACTION = 25;
const CMD_DELETE_REACTION = 26;
const CMD_PULL_MESSAGES_BY_POSITIONS = 43;
const CMD_PULL_CHATTERS = 46;
const CMD_PULL_CHATS = 64;
const CMD_PUSH_BATCH_COPY = 134;
const CMD_PULL_FEED = 1000;
const CMD_PUSH_SID = 6000;
const CMD_PULL_SIDS = 12001;
// https://sf1-scmcdn-cn.feishucdn.com/obj/feishu-static/ee/web-client-next/p/static/js/8.3c339834.js
// 900010|messages.EditMessageRequest|messages.EditMessageResponse
const CMD_EDIT_MESSAGE = 900010;
const HEARTBEAT_MS = 30_000;
const LIVENESS_TIMEOUT_MS = 95_000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toMillis(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value < 1_000_000_000_000 ? value * 1000 : value;
}

export class LarkProtocolClient {
  private readonly credentials: LarkWebCredentials;
  private readonly fetcher: FetchLike;
  private readonly jar: CookieJar;
  private readonly region;
  private handlers?: LarkProtocolClientHandlers;
  private ws?: SimpleWebSocket;
  private heartbeat?: ReturnType<typeof setInterval>;
  private runController?: AbortController;
  private runId = 0;
  private running = false;
  private retryDelay = 2_000;
  private lastStatus?: string;
  private lastTrafficAt = 0;

  constructor(input: { credentials: LarkWebCredentials; fetcher?: FetchLike }) {
    this.credentials = input.credentials;
    this.fetcher = input.fetcher ?? fetch;
    this.region = getRegion(input.credentials.region);
    this.jar = new CookieJar(input.credentials.cookies, this.region.domain, input.credentials.cookieEntries);
  }

  start(handlers: LarkProtocolClientHandlers): void {
    if (this.running) return;
    this.handlers = handlers;
    this.running = true;
    const myRunId = ++this.runId;
    const controller = new AbortController();
    this.runController = controller;
    void this.runLoop(myRunId, controller.signal);
  }

  stop(): void {
    this.running = false;
    this.runId += 1;
    this.runController?.abort();
    this.runController = undefined;
    this.clearHeartbeat();
    const ws = this.ws;
    this.ws = undefined;
    if (ws) {
      try { ws.close(); } catch { /* ignore */ }
      try { ws.terminate(); } catch { /* ignore */ }
    }
  }

  private isCurrent(runId: number): boolean {
    return this.running && this.runId === runId;
  }

  private status(runId: number, state: LarkProtocolStatus['state'], error?: string): void {
    if (runId !== this.runId) return;
    const signature = `${state}:${error ?? ''}`;
    if (signature === this.lastStatus) return;
    this.lastStatus = signature;
    this.handlers?.onStatus({ state, ...(error ? { error } : {}) });
  }

  private async runLoop(runId: number, signal: AbortSignal): Promise<void> {
    try {
      while (this.isCurrent(runId)) {
        try {
          const ws = await this.connectOnce(runId, signal);
          if (!this.isCurrent(runId)) {
            ws.terminate();
            break;
          }
          await this.waitForClose(ws);
          if (!this.isCurrent(runId)) break;
          this.status(runId, 'reconnecting', 'WebSocket 已断开');
          this.retryDelay = 10_000;
        } catch (error) {
          if (!this.isCurrent(runId)) break;
          const message = errorMessage(error);
          if (error instanceof LarkProtocolError && error.authExpired) {
            this.running = false;
            this.status(runId, 'expired', message);
            break;
          }
          this.status(runId, 'reconnecting', message);
          this.retryDelay = Math.min(30_000, Math.max(4_000, this.retryDelay * 2));
        }
        await this.sleep(runId, this.retryDelay);
      }
    } finally {
      if (this.runId === runId) {
        this.running = false;
        this.clearHeartbeat();
        this.handlers?.onLoopExit?.();
      }
    }
  }

  private async connectOnce(runId: number, signal: AbortSignal): Promise<SimpleWebSocket> {
    const url = await this.buildWsUrl(signal);
    if (!this.isCurrent(runId)) throw new Error('Client stopped before WebSocket connect');

    return new Promise<SimpleWebSocket>((resolve, reject) => {
      const ws = new SimpleWebSocket(url, {
        headers: { 'user-agent': WEB_USER_AGENT },
        handshakeTimeout: 15_000,
        signal,
      });
      let settled = false;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        ws.terminate();
        reject(error);
      };
      ws.once('open', () => {
        if (settled || !this.isCurrent(runId)) {
          ws.terminate();
          if (!settled) { settled = true; reject(new Error('Stale WebSocket open')); }
          return;
        }
        settled = true;
        this.ws = ws;
        this.retryDelay = 2_000;
        this.lastTrafficAt = Date.now();
        this.status(runId, 'connected');
        ws.on('message', (data: Buffer) => {
          if (!this.isCurrent(runId) || this.ws !== ws) return;
          this.lastTrafficAt = Date.now();
          void this.handleRawFrame(runId, ws, data);
        });
        ws.on('pong', () => {
          if (this.ws === ws) this.lastTrafficAt = Date.now();
        });
        ws.on('ping', () => {
          if (this.ws === ws) this.lastTrafficAt = Date.now();
        });
        ws.on('error', (error: Error) => {
          if (this.ws === ws) this.status(runId, 'reconnecting', error.message);
        });
        ws.on('close', () => {
          if (this.ws === ws) {
            this.ws = undefined;
            this.clearHeartbeat();
          }
        });
        this.startHeartbeat(runId, ws);
        resolve(ws);
      });
      ws.once('error', (error: Error) => fail(error));
      ws.once('close', () => fail(new Error('WebSocket closed before open')));
    });
  }

  private waitForClose(ws: SimpleWebSocket): Promise<void> {
    if (ws.readyState === WS_CLOSED) return Promise.resolve();
    return new Promise(resolve => {
      ws.once('close', () => resolve());
    });
  }

  private async sleep(runId: number, ms: number): Promise<void> {
    const deadline = Date.now() + ms;
    while (this.isCurrent(runId) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, Math.min(250, deadline - Date.now())));
    }
  }

  private startHeartbeat(runId: number, ws: SimpleWebSocket): void {
    this.clearHeartbeat();
    this.heartbeat = setInterval(() => {
      if (!this.isCurrent(runId) || this.ws !== ws || ws.readyState !== WS_OPEN) return;
      if (Date.now() - this.lastTrafficAt > LIVENESS_TIMEOUT_MS) {
        this.status(runId, 'reconnecting', 'WebSocket 心跳超时，正在重连');
        ws.terminate();
        return;
      }
      try { ws.send(encodeHeartbeatPacket()); } catch { ws.terminate(); }
    }, HEARTBEAT_MS);
    this.heartbeat.unref?.();
  }

  private clearHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
  }

  private async handleRawFrame(runId: number, ws: SimpleWebSocket, raw: Buffer): Promise<void> {
    if (!this.isCurrent(runId) || this.ws !== ws) return;
    let decoded;
    try {
      decoded = decodeFrame(raw);
    } catch {
      return;
    }
    const packet = decoded.packet;
    if (!packet) return;
    if (packet.sid && ws.readyState === WS_OPEN && this.ws === ws) {
      try { ws.send(encodeAckPacket(packet.sid)); } catch { /* ignore */ }
    }
    const cmd = Number(packet.cmd ?? 0);
    try {
      if (cmd === CMD_PUSH_MESSAGES) {
        for (const msg of decodePushMessages(packet.payload ?? Buffer.alloc(0))) {
          if (!this.isCurrent(runId)) return;
          await this.handlers?.onMessage(msg);
        }
      } else if (cmd === CMD_PUSH_SID) {
        const sids = [packet.sid, ...(packet.compactedSids ?? []).map(String)]
          .filter((sid): sid is string => Boolean(sid));
        if (sids.length) await this.pullSids(runId, [...new Set(sids)]);
      } else if (cmd === CMD_PUSH_BATCH_COPY) {
        await this.handleBatchCopy(runId, packet.payload ?? Buffer.alloc(0));
      }
    } catch {
      /* isolate single push decode errors */
    }
  }

  private async handleBatchCopy(runId: number, payload: Buffer): Promise<void> {
    const batch = decodeBatchCopyMessages(payload);
    const have = new Set(batch.messages.map(msg => msg.messageId));
    const missing = batch.ids.filter(id => !have.has(id));
    const pulled = missing.length ? await this.pullMessagesByIds(missing) : [];
    const messages = [...batch.messages, ...pulled]
      .filter(msg => msg.fromId)
      .sort((a, b) => a.position - b.position);
    for (const msg of messages) {
      if (!this.isCurrent(runId)) return;
      await this.handlers?.onMessage(msg);
    }
  }

  private async pullSids(runId: number, sids: string[]): Promise<void> {
    const payload = await this.gatewayRequest(CMD_PULL_SIDS, encodePullSidsRequest(sids));
    for (const packet of decodePullSidsResponse(payload)) {
      if (!this.isCurrent(runId)) return;
      if (Number(packet.cmd ?? 0) !== CMD_PUSH_MESSAGES || !packet.payload?.length) continue;
      for (const msg of decodePushMessages(packet.payload)) {
        if (!this.isCurrent(runId)) return;
        await this.handlers?.onMessage(msg);
      }
    }
  }

  async pullMessagesByIds(messageIds: string[]): Promise<LarkIncomingMessage[]> {
    const ids = messageIds.map(id => id.trim()).filter(Boolean);
    if (!ids.length) return [];
    const payload = await this.gatewayRequest(CMD_PULL_MESSAGES, encodePullMessagesByIdsRequest(ids));
    return decodePullMessagesByIdsResponse(payload);
  }

  async lookup(chatIds: string[], userIds: string[]): Promise<{
    chats: Map<string, LarkChatInfo>;
    chatters: Map<string, LarkChatterInfo>;
  }> {
    const [chats, chatters] = await Promise.all([
      chatIds.length
        ? this.gatewayRequest(CMD_PULL_CHATS, encodePullChatsRequest(chatIds))
          .then(decodeChatsResponse)
          .catch(() => [] as LarkChatInfo[])
        : Promise.resolve([] as LarkChatInfo[]),
      userIds.length
        ? this.gatewayRequest(CMD_PULL_CHATTERS, encodePullChattersRequest(userIds))
          .then(decodeChattersResponse)
          .catch(() => [] as LarkChatterInfo[])
        : Promise.resolve([] as LarkChatterInfo[]),
    ]);
    return {
      chats: new Map(chats.map(chat => [chat.id, chat])),
      chatters: new Map(chatters.map(chatter => [chatter.id, chatter])),
    };
  }

  async listChats(options: {
    maxInboxPages?: number;
    maxDonePages?: number;
    maxChats?: number;
    deadlineMs?: number;
    stopWhen?: (chats: readonly LarkAvailableChat[]) => boolean;
  } = {}): Promise<LarkAvailableChat[]> {
    const maxInboxPages = Math.max(1, Math.floor(options.maxInboxPages ?? 1));
    const maxDonePages = Math.max(0, Math.floor(options.maxDonePages ?? 0));
    const maxChats = Math.max(1, Math.floor(options.maxChats ?? maxInboxPages * 100 + maxDonePages * 100));
    const deadline = options.deadlineMs ? Date.now() + options.deadlineMs : Number.POSITIVE_INFINITY;

    const byId = new Map<string, LarkAvailableChat>();
    const boxes: Array<{ box: 1 | 2; maxPages: number }> = [
      { box: 1, maxPages: maxInboxPages },
      ...(maxDonePages > 0 ? [{ box: 2 as const, maxPages: maxDonePages }] : []),
    ];

    let stopped = false;
    for (const { box, maxPages } of boxes) {
      if (stopped || byId.size >= maxChats || Date.now() >= deadline) break;
      let cursor: string | undefined;
      for (let page = 0; page < maxPages; page++) {
        if (byId.size >= maxChats || Date.now() >= deadline) break;
        let payload: Buffer;
        try {
          payload = await this.gatewayRequest(CMD_PULL_FEED, encodePullFeedCardsRequest({ box, cursor, count: 100 }));
        } catch (error) {
          // Box 2 (Done) or later pages failing must not discard already-fetched inbox chats.
          if (box === 1 && page === 0) throw error;
          break;
        }
        const decoded = decodeFeedCardsPage(payload);
        const cards = decoded.cards.filter(card => card.type === 1 && card.id);
        const updateTimes = new Map(cards.map(card => [card.id, card.updateTime]));
        const inlineById = new Map(decoded.inlineChats.map(chat => [chat.id, chat]));
        const missingIds = [...new Set(cards.map(card => card.id))].filter(id => !inlineById.has(id));
        if (missingIds.length) {
          const pulled = await this.gatewayRequest(CMD_PULL_CHATS, encodePullChatsRequest(missingIds))
            .then(decodeChatsResponse)
            .catch(() => [] as LarkChatInfo[]);
          for (const chat of pulled) inlineById.set(chat.id, chat);
        }

        const pageAdded: LarkAvailableChat[] = [];
        for (const chat of inlineById.values()) {
          const entry: LarkAvailableChat = { ...chat, updateTime: updateTimes.get(chat.id) ?? 0 };
          const prev = byId.get(chat.id);
          if (!prev) {
            byId.set(chat.id, entry);
            pageAdded.push(entry);
          } else if (entry.updateTime > prev.updateTime || entry.lastMessagePosition > prev.lastMessagePosition) {
            byId.set(chat.id, {
              ...prev,
              ...entry,
              updateTime: Math.max(prev.updateTime, entry.updateTime),
              lastMessagePosition: Math.max(prev.lastMessagePosition, entry.lastMessagePosition),
            });
          }
        }

        if (pageAdded.length > 0 && options.stopWhen?.(pageAdded)) {
          stopped = true;
          break;
        }
        const nextCursor = decoded.nextCursor;
        if (!nextCursor || nextCursor === '0' || nextCursor === cursor || cards.length === 0 || pageAdded.length === 0) {
          break;
        }
        cursor = nextCursor;
      }
    }

    return [...byId.values()]
      .sort((a, b) => b.updateTime - a.updateTime)
      .slice(0, maxChats);
  }

  async history(chatId: string, beforePosition: number, limit: number): Promise<LarkIncomingMessage[]> {
    const end = Math.max(0, Math.floor(beforePosition));
    const count = Math.min(50, Math.max(1, Math.floor(limit)));
    if (!chatId || end <= 0) return [];
    const start = Math.max(1, end - count + 1);
    const positions = Array.from({ length: end - start + 1 }, (_, idx) => start + idx);
    const payload = await this.gatewayRequest(
      CMD_PULL_MESSAGES_BY_POSITIONS,
      encodePullMessagesByPositionsRequest(chatId, positions),
    );
    return decodePullMessagesByPositionsResponse(payload).sort((a, b) => a.position - b.position);
  }

  /**
   * Backfills recent messages per chat using per-chat position cursors; isolates failures per chat
   * so one transient failure never skips remaining chats.
   */
  async syncRecent(
    sinceMs: number,
    chatCursors: Map<string, number>,
    options: { backfill?: boolean } = {},
  ): Promise<{ delivered: number; chats: LarkAvailableChat[] }> {
    const chats = await this.listChats();
    const candidates = chats
      .filter(chat => chat.lastMessagePosition > 0 && (!sinceMs || !chat.updateTime || toMillis(chat.updateTime) >= sinceMs))
      .slice(0, 30);

    let delivered = 0;
    for (const chat of candidates) {
      const last = chat.lastMessagePosition;
      const prevCursor = chatCursors.get(chat.id);
      const start = prevCursor !== undefined && prevCursor < last
        ? Math.max(1, Math.max(prevCursor + 1, last - 49))
        : Math.max(1, last - 19);
      if (start > last) continue;

      try {
        const positions = Array.from({ length: last - start + 1 }, (_, idx) => start + idx);
        const payload = await this.gatewayRequest(
          CMD_PULL_MESSAGES_BY_POSITIONS,
          encodePullMessagesByPositionsRequest(chat.id, positions),
        );
        const messages = decodePullMessagesByPositionsResponse(payload).sort((a, b) => a.position - b.position);
        let maxPos = prevCursor ?? 0;
        for (const message of messages) {
          if (message.position > maxPos) maxPos = message.position;
          const createdAt = toMillis(message.createTime);
          if (sinceMs > 0 && prevCursor === undefined && (!createdAt || createdAt < sinceMs)) continue;
          await this.handlers?.onMessage(message, { backfill: options.backfill ?? true });
          delivered += 1;
        }
        chatCursors.set(chat.id, Math.max(maxPos, last));
      } catch {
        // Isolate per-chat failures so remaining chats still backfill and this chat retries next cycle.
      }
    }
    return { delivered, chats };
  }

  async sendText(input: {
    chatId: string;
    text: string;
    cid?: string;
    rootId?: string;
    parentId?: string;
    quote?: boolean;
    threadChat?: boolean;
  }): Promise<{ messageId: string }> {
    const payload = encodePutMessageRequest(input);
    const content = await this.gatewayRequest(CMD_PUT_MESSAGE, payload);
    const messageId = decodePutMessageResponse(content);
    if (!messageId || messageId.startsWith('-')) {
      throw new LarkProtocolError('LARK_SEND_REJECTED', '飞书网关没有返回有效消息 ID，消息可能未发出');
    }
    return { messageId };
  }

  async editText(messageId: string, markdown: string): Promise<void> {
    const content = await this.gatewayRequest(CMD_EDIT_MESSAGE, encodeEditMessageRequest({ messageId, markdown }));
    if (decodeEditMessageResponse(content) !== messageId) {
      throw new LarkProtocolError('LARK_EDIT_NOT_CONFIRMED', '飞书网关未确认消息编辑');
    }
  }

  async recall(messageId: string): Promise<void> {
    if (!/^[1-9]\d*$/.test(messageId)) throw new LarkProtocolError('LARK_RECALL_INVALID_ID', '无效的飞书网页消息 ID');
    const content = await this.gatewayRequest(CMD_RECALL_MESSAGE, encodeRecallMessageRequest(messageId));
    if (decodeRecallMessageResponse(content) === undefined) {
      throw new LarkProtocolError('LARK_RECALL_NOT_CONFIRMED', '飞书网关未确认消息撤回');
    }
  }

  async react(messageId: string, type: string): Promise<{ count: number }> {
    if (!messageId || !type) return { count: 0 };
    const payload = await this.gatewayRequest(CMD_PUT_REACTION, encodePutReactionRequest(messageId, type));
    const response = payload.length ? decodePutReactionResponse(payload) : { count: 0 };
    if (!(response.count > 0)) {
      throw new LarkProtocolError('LARK_REACTION_NOT_APPLIED', '飞书网关未确认表情添加（count=0）');
    }
    return response;
  }

  async unreact(messageId: string, type: string): Promise<void> {
    if (!messageId || !type) return;
    await this.gatewayRequest(CMD_DELETE_REACTION, encodeDeleteReactionRequest(messageId, type));
  }

  private async gatewayRequest(cmd: number, payload: Buffer): Promise<Buffer> {
    const packet = { payloadType: 1, cmd, cid: generateLongRequestId(), payload };
    const response = await fetchWithRegionJar(
      this.fetcher,
      this.region.gatewayUrl,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/x-protobuf',
          accept: '*/*',
          origin: this.region.webOrigin,
          referer: `${this.region.webOrigin}/`,
          'user-agent': WEB_USER_AGENT,
          'x-appid': this.credentials.webAppId || this.region.webAppId,
          'x-command': String(cmd),
          'x-command-version': '5.7.0',
          'x-lgw-os-type': '1',
          'x-lgw-terminal-type': '2',
          'x-source': 'web',
          'x-web-version': '3.9.32',
          'x-request-id': generateLongRequestId(),
        },
        body: new Uint8Array(encodePacket(packet)),
        signal: AbortSignal.timeout(15_000),
      },
      this.jar,
      this.region,
    );
    const raw = Buffer.from(await response.arrayBuffer());
    if (!response.ok) {
      let detail = '';
      try {
        const errPacket = decodePacket(raw);
        detail = errPacket.sid?.trim() || errPacket.payload?.toString('utf8').trim() || '';
      } catch {
        detail = raw.toString('utf8').trim().slice(0, 200);
      }
      throw new LarkProtocolError(
        'LARK_GATEWAY_HTTP',
        `飞书网关请求失败：HTTP ${response.status}${detail ? `：${detail}` : ''}`,
        response.status === 401 || response.status === 403,
        response.status,
      );
    }
    const decoded = decodePacket(raw);
    if (typeof decoded.status === 'number' && decoded.status !== 0) {
      throw new LarkProtocolError(
        'LARK_GATEWAY_STATUS',
        `飞书网关返回错误（status ${decoded.status}）${decoded.sid?.trim() ? `：${decoded.sid.trim()}` : ''}`,
      );
    }
    return decoded.payload ?? Buffer.alloc(0);
  }

  private async buildWsUrl(signal: AbortSignal): Promise<string> {
    const { ticket, deviceId } = await this.getTicket(signal);
    const accessKey = generateAccessKey(`2${this.credentials.appKey}${deviceId}f8a69f1719916z`);
    const params = new URLSearchParams({
      accept_encoding: 'gzip',
      sdk_version: '7.72.8',
      version_code: '7.72.8',
      type: 'sdk_main',
      platform: '',
      terminal_type: '2',
      device_model: '',
      lark_version: '7.72.0',
      net_status: '5',
      lark_env: 'online',
      request_id: generateRequestId(),
      aid: '1',
      fpid: '2',
      device_id: deviceId,
      access_key: accessKey,
      ticket,
    });
    return `${this.region.wsUrl}?${params.toString()}`;
  }

  private async getTicket(signal: AbortSignal): Promise<{ ticket: string; deviceId: string }> {
    const url = `${this.region.ticketUrl}?local_device_id=${encodeURIComponent(this.credentials.deviceId)}`;
    const response = await fetchWithRegionJar(
      this.fetcher,
      url,
      {
        headers: { 'user-agent': WEB_USER_AGENT },
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      },
      this.jar,
      this.region,
    );
    if (response.status >= 500 || response.status === 429) {
      throw new LarkProtocolError('LARK_TICKET_TRANSIENT', `获取 WebSocket ticket 暂时失败：HTTP ${response.status}`, false);
    }
    let payload: Record<string, unknown> | undefined;
    try {
      const parsed = (await response.json()) as unknown;
      if (parsed && typeof parsed === 'object') payload = parsed as Record<string, unknown>;
    } catch {
      // Non-JSON response on 2xx/4xx/5xx (e.g. proxy HTML) is treated as transient unless 401/403.
      throw new LarkProtocolError(
        'LARK_TICKET_TRANSIENT',
        `获取 WebSocket ticket 返回非 JSON 响应：HTTP ${response.status}`,
        response.status === 401 || response.status === 403,
      );
    }
    const ticket = typeof payload?.ticket === 'string' ? payload.ticket : '';
    if (!ticket) {
      const message = typeof payload?.message === 'string' ? payload.message : `HTTP ${response.status}`;
      const isAuthFailure = response.status === 401
        || response.status === 403
        || (typeof payload?.code === 'number' && payload.code !== 0)
        || /login|session|auth|expired|invalid|token/i.test(message);
      throw new LarkProtocolError(
        isAuthFailure ? 'LARK_TICKET_FAILED' : 'LARK_TICKET_TRANSIENT',
        isAuthFailure ? `飞书网页会话已失效：${message}` : `获取 WebSocket ticket 失败：${message}`,
        isAuthFailure,
      );
    }
    const deviceId = typeof payload?.device_id === 'string' && payload.device_id ? payload.device_id : this.credentials.deviceId;
    return { ticket, deviceId };
  }
}
