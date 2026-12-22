import type { DeliveryMode, LarkChatSummary, LarkUserMessage, TwinSettings } from './types.js';

export interface SensitiveHit {
  label: string;
}

const SENSITIVE_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: '私钥内容', pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/ },
  { label: 'OpenAI / 通用 sk- 密钥', pattern: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/ },
  { label: 'GitHub Token', pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { label: 'AWS Access Key', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: 'JWT 令牌', pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { label: '飞书 App Secret / Tenant Token', pattern: /\b(?:t-|u-)[a-z0-9]{24,}\b/i },
];

/** Scans outbound text before sending as the user; any hit forces inbox draft approval. */
export function scanSensitiveContent(text: string): SensitiveHit[] {
  const hits: SensitiveHit[] = [];
  for (const rule of SENSITIVE_PATTERNS) {
    if (rule.pattern.test(text)) hits.push({ label: rule.label });
  }
  return hits;
}

/**
 * Matches a chat against a user-configured rule list:
 * - `*` wildcard, exact `chatId` / `openChatId`
 * - exact case-insensitive match against the cached display name of an ID rule (bridges `oc_...` ↔ numeric Web ID when Web omits `openChatId`)
 * - case-insensitive substring match for non-ID keyword rules
 */
export function matchesChatList(
  chat: Pick<LarkChatSummary, 'chatId' | 'openChatId' | 'name'>,
  entries: readonly string[],
  resolveRuleName?: (rule: string) => string | undefined,
): boolean {
  if (!entries.length) return false;
  const lowerName = chat.name.trim().toLowerCase();
  for (const raw of entries) {
    const rule = raw.trim();
    if (!rule) continue;
    if (rule === '*' || rule === chat.chatId || (chat.openChatId && rule === chat.openChatId)) return true;
    const isIdRule = rule.startsWith('oc_') || /^\d{8,}$/.test(rule);
    if (isIdRule) {
      const resolved = resolveRuleName?.(rule)?.trim().toLowerCase();
      if (resolved && lowerName && lowerName === resolved) return true;
      continue;
    }
    if (lowerName && lowerName.includes(rule.toLowerCase())) return true;
  }
  return false;
}

/**
 * Whether messages from `chat` may trigger the twin under the current listen scope.
 * When `listenScope === 'recent'` and `recentChatIds` is provided, strictly restricts to that top-N set.
 */
export function isChatAllowed(
  chat: Pick<LarkChatSummary, 'chatId' | 'openChatId' | 'name' | 'chatType'>,
  settings: TwinSettings,
  recentChatIds?: ReadonlySet<string>,
  resolveRuleName?: (rule: string) => string | undefined,
): boolean {
  if (settings.listenScope === 'recent') {
    if (!recentChatIds) return true;
    return recentChatIds.has(chat.chatId) || Boolean(chat.openChatId && recentChatIds.has(chat.openChatId));
  }
  return matchesChatList(chat, settings.allowedChats, resolveRuleName);
}

/**
 * Resolves effective delivery mode for a turn, taking sensitive scan, one-shot overrides,
 * explicit per-chat draft overrides, p2p policy, and auto-send lists into account.
 */
export function resolveDeliveryDecision(input: {
  chat: Pick<LarkChatSummary, 'chatId' | 'openChatId' | 'name' | 'chatType'>;
  settings: TwinSettings;
  override?: DeliveryMode;
  delivery?: DeliveryMode;
  triggeredByAtMe?: boolean;
  answer: string;
  resolveRuleName?: (rule: string) => string | undefined;
}): { mode: DeliveryMode; reason?: string; forcedByGuard?: string } {
  if (input.triggeredByAtMe) {
    const reason = '他人 @你 触发，按安全策略强制转入草稿审核';
    return { mode: 'draft', reason, forcedByGuard: reason };
  }
  const hits = scanSensitiveContent(input.answer);
  if (hits.length > 0) {
    return {
      mode: 'draft',
      forcedByGuard: `检测到疑似敏感凭据（${hits.map(item => item.label).join('、')}），已强制转为人工审核`,
    };
  }
  if (input.override) return { mode: input.override };
  if (input.delivery) return { mode: input.delivery };
  if (input.chat.chatType === 'p2p' && input.settings.directMessageAutoSend) return { mode: 'auto' };
  // Explicit per-chat draft override wins over wildcard/keyword auto-send rules.
  if (matchesChatList(input.chat, input.settings.draftOverrideChats, input.resolveRuleName)) return { mode: 'draft' };
  if (matchesChatList(input.chat, input.settings.autoSendChats, input.resolveRuleName)) return { mode: 'auto' };
  return { mode: input.settings.defaultDelivery };
}

/** True when a message looks like one emitted by this plugin (prevents self-trigger loops). */
export function isSelfEmittedMessage(
  message: Pick<LarkUserMessage, 'messageId' | 'text' | 'cid'>,
  sentIds: ReadonlySet<string>,
  signature: string,
  sentCids?: ReadonlySet<string>,
): boolean {
  if (sentIds.has(message.messageId)) return true;
  if (message.cid && sentCids?.has(message.cid)) return true;
  const trimmedSig = signature.trim();
  if (trimmedSig && message.text.trimEnd().endsWith(trimmedSig)) return true;
  return false;
}

export function formatOutboundReply(answer: string, signature: string): string {
  const body = answer.trim();
  const sig = signature.trim();
  if (!sig || body.endsWith(sig)) return body;
  return `${body}\n\n${sig}`;
}
