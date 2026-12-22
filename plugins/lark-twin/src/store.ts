import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { matchesChatList } from './guard.js';
import { isStreamMode, MAX_TRIGGER_ROUTES, normalizeExecutorTarget, normalizeTriggerRoutes, routePrefixKey } from './types.js';
import type { AuditEntry, ChatPolicyOverride, DeliveryMode, LarkChatSummary, PendingDraft, TriggerRoute, TwinSettings } from './types.js';

interface PersistedState {
  version: 3;
  seenIds: string[];
  sentIds: string[];
  sentCids?: string[];
  drafts: PendingDraft[];
  recentChats: LarkChatSummary[];
  threadSessions: Record<string, string>;
  chatPolicies: Record<string, ChatPolicyOverride>;
  routes?: TriggerRoute[];
  chatNames?: Record<string, string>;
  chatAliases?: Record<string, string>;
  chatNameHistory?: Record<string, string[]>;
  allowedChats?: string[];
  legacyChatRules?: string[];
  legacyRulesSeeded?: boolean;
}

type ChatAddress = Pick<LarkChatSummary, 'chatId' | 'openChatId' | 'name'>;
type ReadableState = Partial<Omit<PersistedState, 'version' | 'chatPolicies'>> & {
  version?: number;
  chatPolicies?: Record<string, unknown>;
  autoSendChats?: string[];
  draftOverrideChats?: string[];
};

const MAX_SEEN_IDS = 4000;
const MAX_SENT_IDS = 2000;
const MAX_SENT_CIDS = 1000;
const MAX_DRAFTS = 40;
const MAX_RECENT_CHATS = 200;
const MAX_THREAD_SESSIONS = 300;
const MAX_CHAT_NAMES = 500;
const MAX_CHAT_NAME_HISTORY = 8;
const MAX_AUDIT_CACHE = 30;

function uniqueTrimmed(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of values) {
    const v = raw.trim();
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

function isChatId(key: string): boolean {
  return key.startsWith('oc_') || /^\d{8,}$/.test(key);
}

function normalizeChatPolicy(value: unknown): ChatPolicyOverride {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const input = value as Record<string, unknown>;
  const policy: ChatPolicyOverride = {};
  const { delivery, replyStyle, sessionStrategy, contextMessages, streamMode, streaming } = input;
  if (delivery === 'draft' || delivery === 'auto') policy.delivery = delivery;
  if (isStreamMode(streamMode)) policy.streamMode = streamMode;
  else if (typeof streaming === 'boolean') policy.streamMode = streaming ? 'edit' : 'off';
  if (replyStyle === 'quote' || replyStyle === 'direct' || replyStyle === 'thread') policy.replyStyle = replyStyle;
  if (sessionStrategy === 'fresh' || sessionStrategy === 'per-thread' || sessionStrategy === 'per-chat' || sessionStrategy === 'member-main') {
    policy.sessionStrategy = sessionStrategy;
  }
  if (typeof contextMessages === 'number' && Number.isFinite(contextMessages)) policy.contextMessages = contextMessages;
  const executor = normalizeExecutorTarget(input.executor);
  if (executor) policy.executor = executor;
  for (const key of ['triggerOnAtMe', 'triggerOnSelfMention'] as const) {
    if (typeof input[key] === 'boolean') policy[key] = input[key];
  }
  for (const key of ['customPrompt', 'replySignature'] as const) {
    if (typeof input[key] === 'string') policy[key] = input[key];
  }
  for (const key of ['prefixes', 'atMeAllowedSenders'] as const) {
    const entries = input[key];
    if (Array.isArray(entries) && entries.every(item => typeof item === 'string')) policy[key] = uniqueTrimmed(entries);
  }
  if (Array.isArray(input.routes)) {
    const routes = normalizeTriggerRoutes(input.routes);
    if (routes.length) policy.routes = routes;
  }
  return policy;
}

export class TwinStore {
  onStateChange?: () => void;
  private readonly seenSet = new Set<string>();
  private readonly sentSet = new Set<string>();
  private readonly sentCidSet = new Set<string>();
  private readonly draftsMap = new Map<string, PendingDraft>();
  private readonly threadSessionsMap = new Map<string, string>();
  private readonly chatNamesMap = new Map<string, string>();
  /** Explicit numeric ID to open-chat-ID pairs observed on the wire. */
  private readonly chatAliasesMap = new Map<string, string>();
  /** Past display names per chat ID, so a rename does not break the ID/name bridge. */
  private readonly chatNameHistoryMap = new Map<string, string[]>();
  private readonly chatPoliciesMap = new Map<string, ChatPolicyOverride>();
  private globalRoutesList: TriggerRoute[] = [];
  /** Retains legacy wildcard/keyword behavior and draft precedence after migration. */
  private readonly legacyChatRules = new Set<string>();
  private recentChatsList: LarkChatSummary[] = [];
  private recentAuditsList: AuditEntry[] = [];
  private allowedChatsList?: string[];
  private legacyRulesSeeded = false;
  private stateFile = '';
  private auditFile = '';
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private saving: Promise<void> = Promise.resolve();
  private loaded = false;

  async init(stateDir: string): Promise<void> {
    if (this.loaded) return;
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    this.stateFile = join(stateDir, 'state.json');
    this.auditFile = join(stateDir, 'audit.jsonl');

    try {
      const raw = await readFile(this.stateFile, 'utf8');
      const parsed = JSON.parse(raw) as ReadableState;
      for (const id of parsed.seenIds ?? []) if (typeof id === 'string') this.seenSet.add(id);
      for (const id of parsed.sentIds ?? []) if (typeof id === 'string') this.sentSet.add(id);
      for (const cid of parsed.sentCids ?? []) if (typeof cid === 'string') this.sentCidSet.add(cid);
      const now = Date.now();
      for (const draft of parsed.drafts ?? []) {
        if (draft?.id && Date.parse(draft.expiresAt) > now) this.draftsMap.set(draft.id, draft);
      }
      if (Array.isArray(parsed.recentChats)) {
        this.recentChatsList = parsed.recentChats.slice(0, MAX_RECENT_CHATS);
      }
      if (parsed.threadSessions && typeof parsed.threadSessions === 'object') {
        for (const [k, v] of Object.entries(parsed.threadSessions)) {
          if (typeof v === 'string' && v) this.threadSessionsMap.set(k, v);
        }
      }
      if (Array.isArray(parsed.allowedChats)) {
        this.allowedChatsList = uniqueTrimmed(parsed.allowedChats.filter((v): v is string => typeof v === 'string'));
      }
      if (Array.isArray(parsed.routes)) {
        this.globalRoutesList = normalizeTriggerRoutes(parsed.routes);
      }
      if (parsed.version === 3) {
        for (const [key, value] of Object.entries(parsed.chatPolicies ?? {})) {
          const policy = normalizeChatPolicy(value);
          if (Object.keys(policy).length) this.chatPoliciesMap.set(key, policy);
          if (value && typeof value === 'object' && Object.hasOwn(value, 'streaming')) this.scheduleSave();
        }
        this.legacyRulesSeeded = parsed.legacyRulesSeeded === true;
        for (const key of parsed.legacyChatRules ?? []) {
          if (typeof key === 'string' && this.chatPoliciesMap.has(key)) this.legacyChatRules.add(key);
        }
      }
      for (const chat of this.recentChatsList) this.indexChatName(chat);
      for (const [id, openId] of Object.entries(parsed.chatAliases ?? {})) {
        if (typeof openId === 'string') this.indexChatAlias(id, openId);
      }
      if (parsed.chatNameHistory && typeof parsed.chatNameHistory === 'object') {
        for (const [id, names] of Object.entries(parsed.chatNameHistory)) {
          if (Array.isArray(names)) {
            this.chatNameHistoryMap.set(id, uniqueTrimmed(names.filter((n): n is string => typeof n === 'string')).slice(0, MAX_CHAT_NAME_HISTORY));
          }
        }
      }
      for (const [id, name] of Object.entries(parsed.chatNames ?? {})) {
        if (typeof name === 'string' && name.trim()) this.setChatName(id, name.trim());
      }
      if (parsed.version !== 3) {
        this.migrateDeliveryRules(parsed.autoSendChats, 'auto');
        this.migrateDeliveryRules(parsed.draftOverrideChats, 'draft');
        this.legacyRulesSeeded = Array.isArray(parsed.autoSendChats);
        this.scheduleSave();
      }
    } catch {
      /* first run or empty state */
    }

    try {
      const rawAudit = await readFile(this.auditFile, 'utf8');
      const lines = rawAudit.trim().split('\n').filter(Boolean).slice(-MAX_AUDIT_CACHE);
      this.recentAuditsList = lines
        .map(line => {
          try { return JSON.parse(line) as AuditEntry; } catch { return undefined; }
        })
        .filter((item): item is AuditEntry => item !== undefined)
        .reverse();
    } catch {
      /* no audit log yet */
    }

    this.loaded = true;
  }

  /** One-time migration from legacy host settings when `state.json` has no saved rules yet. */
  seedChatRules(allowed: readonly string[], autoSend: readonly string[], draftOverrides: readonly string[] = []): void {
    let changed = false;
    if (this.allowedChatsList === undefined) {
      this.allowedChatsList = uniqueTrimmed(allowed);
      changed = true;
    }
    if (!this.legacyRulesSeeded) {
      this.migrateDeliveryRules(autoSend, 'auto');
      this.migrateDeliveryRules(draftOverrides, 'draft');
      this.legacyRulesSeeded = true;
      changed = true;
    }
    if (changed) this.saveViewChange();
  }

  allowedChats(): string[] {
    return [...(this.allowedChatsList ?? [])];
  }

  getRoutes(): TriggerRoute[] {
    return this.globalRoutesList.map(route => ({ prefix: route.prefix, executor: { ...route.executor } }));
  }

  upsertRoute(route: TriggerRoute): void {
    const key = routePrefixKey(route.prefix);
    const next = this.globalRoutesList.filter(item => routePrefixKey(item.prefix) !== key);
    if (next.length >= MAX_TRIGGER_ROUTES) return;
    const existingIndex = this.globalRoutesList.findIndex(item => routePrefixKey(item.prefix) === key);
    const entry: TriggerRoute = { prefix: route.prefix.trim(), executor: { ...route.executor } };
    if (existingIndex >= 0) {
      const updated = [...this.globalRoutesList];
      updated[existingIndex] = entry;
      this.globalRoutesList = updated;
    } else {
      this.globalRoutesList = [...this.globalRoutesList, entry];
    }
    this.saveViewChange();
  }

  removeRoute(prefix: string): boolean {
    const key = routePrefixKey(prefix);
    const next = this.globalRoutesList.filter(item => routePrefixKey(item.prefix) !== key);
    if (next.length === this.globalRoutesList.length) return false;
    this.globalRoutesList = next;
    this.saveViewChange();
    return true;
  }

  autoSendChats(): string[] {
    return this.deliveryRules('auto');
  }

  draftOverrideChats(): string[] {
    return this.deliveryRules('draft');
  }

  private deliveryRules(mode: DeliveryMode): string[] {
    return [...this.chatPoliciesMap].filter(([, policy]) => policy.delivery === mode).map(([key]) => key);
  }

  private migrateDeliveryRules(rules: readonly string[] | undefined, delivery: DeliveryMode): void {
    if (!Array.isArray(rules)) return;
    for (const rule of uniqueTrimmed(rules.filter((item): item is string => typeof item === 'string'))) {
      const key = this.canonicalChatId(rule);
      const current = this.chatPoliciesMap.get(key);
      if (current?.delivery && (!this.legacyChatRules.has(key) || current.delivery === 'draft')) continue;
      this.chatPoliciesMap.set(key, { ...current, delivery });
      this.legacyChatRules.add(key);
    }
  }

  addAllowedChat(rule: string): boolean {
    const trimmed = rule.trim();
    if (!trimmed) return false;
    const current = this.allowedChatsList ?? [];
    if (current.includes(trimmed)) return false;
    this.allowedChatsList = [...current, trimmed];
    this.saveViewChange();
    return true;
  }

  removeAllowedChat(ids: readonly string[]): boolean {
    const targets = new Set(ids.map(v => v.trim()).filter(Boolean));
    if (!targets.size || !this.allowedChatsList) return false;
    const next = this.allowedChatsList.filter(item => !targets.has(item));
    if (next.length === this.allowedChatsList.length) return false;
    this.allowedChatsList = next;
    for (const key of targets) {
      if (this.legacyChatRules.has(this.canonicalChatId(key))) this.patchChatPolicy(key, { delivery: undefined });
    }
    this.saveViewChange();
    return true;
  }

  /** Compatibility entry point for the existing settings page. */
  setChatDeliveryOverride(id: string, aliases: readonly string[], mode: DeliveryMode): void {
    const key = this.canonicalChatId(id.trim());
    if (!key) return;
    const targets = new Set(uniqueTrimmed([...aliases, key]).map(alias => this.canonicalChatId(alias)));
    let combined: ChatPolicyOverride = {};
    for (const alias of targets) {
      combined = { ...combined, ...this.chatPoliciesMap.get(alias) };
      this.chatPoliciesMap.delete(alias);
      this.legacyChatRules.delete(alias);
    }
    if (isChatId(key)) {
      this.patchChatPolicy(key, { ...combined, delivery: mode });
    } else {
      this.chatPoliciesMap.set(key, { ...combined, delivery: mode });
      this.legacyChatRules.add(key);
    }
    this.saveViewChange();
  }

  getChatPolicy(chat: string | ChatAddress): ChatPolicyOverride | undefined {
    const entries = this.matchingChatPolicies(chat);
    if (!entries.length) return undefined;
    let combined: ChatPolicyOverride = {};
    for (const [, policy] of entries) combined = { ...combined, ...policy };
    return structuredClone(combined);
  }

  setChatPolicy(chat: string | ChatAddress, policy: ChatPolicyOverride): void {
    this.writeChatPolicy(chat, normalizeChatPolicy(policy), false);
  }

  patchChatPolicy(chat: string | ChatAddress, patch: ChatPolicyOverride): void {
    this.writeChatPolicy(chat, normalizeChatPolicy({ ...this.getChatPolicy(chat), ...patch }), !Object.hasOwn(patch, 'delivery'));
  }

  clearChatPolicy(chat: string | ChatAddress): void {
    this.setChatPolicy(chat, {});
  }

  listChatPolicies(): Record<string, ChatPolicyOverride> {
    return structuredClone(Object.fromEntries(this.chatPoliciesMap));
  }

  /** Resolves migrated rules with their original draft-before-auto ordering. */
  chatDelivery(
    chat: ChatAddress,
    legacyFallback?: Pick<TwinSettings, 'autoSendChats' | 'draftOverrideChats'>,
    ignoreLegacyRules = false,
  ): DeliveryMode | undefined {
    const entries = this.matchingChatPolicies(chat);
    const explicit = entries.findLast(([key, policy]) => !this.legacyChatRules.has(key) && policy.delivery)?.[1].delivery;
    if (explicit || ignoreLegacyRules) return explicit;
    const byMode = (mode: DeliveryMode) => [...this.legacyChatRules].filter(key => this.chatPoliciesMap.get(key)?.delivery === mode);
    const draftKeys = byMode('draft');
    const autoKeys = byMode('auto');
    if (!this.legacyRulesSeeded) {
      draftKeys.push(...(legacyFallback?.draftOverrideChats ?? []));
      autoKeys.push(...(legacyFallback?.autoSendChats ?? []));
    }
    if (!draftKeys.length && !autoKeys.length) return undefined;
    const { ids, inferredIds, name } = this.chatPolicyAddress(chat);
    const matches = (keys: string[]) => {
      return keys.some(key => ids.has(key) || ids.has(this.canonicalChatId(key)) || inferredIds.includes(key))
        || matchesChatList({ ...chat, name: name ?? chat.name }, keys.filter(key => !isChatId(key)));
    };
    if (matches(draftKeys)) return 'draft';
    if (matches(autoKeys)) return 'auto';
    return undefined;
  }

  private writeChatPolicy(chat: string | ChatAddress, policy: ChatPolicyOverride, preserveLegacyDelivery: boolean): void {
    if (typeof chat !== 'string') this.indexChatName(chat);
    const matches = this.matchingChatPolicies(chat);
    const id = (typeof chat === 'string' ? chat : chat.chatId).trim();
    if (!id) return;
    const directKey = this.canonicalChatId(id);
    const [inferredId] = this.chatPoliciesMap.has(directKey) ? [] : this.chatPolicyAddress(chat).inferredIds;
    const key = this.canonicalChatId(
      (typeof chat !== 'string' && chat.openChatId?.trim())
        || (inferredId && !id.startsWith('oc_') ? inferredId : id),
    );
    const legacy = preserveLegacyDelivery && matches.some(([alias]) => this.legacyChatRules.has(alias));
    for (const [alias] of matches) {
      this.chatPoliciesMap.delete(alias);
      this.legacyChatRules.delete(alias);
    }
    if (Object.keys(policy).length) {
      this.chatPoliciesMap.set(key, structuredClone(policy));
      if (legacy && policy.delivery) this.legacyChatRules.add(key);
    }
    this.saveViewChange();
  }

  openChatId(id: string): string | undefined {
    return id.startsWith('oc_') ? id : this.chatAliasesMap.get(id);
  }

  private canonicalChatId(id: string): string {
    return this.chatAliasesMap.get(id) ?? id;
  }

  private chatPolicyAddress(chat: string | ChatAddress): { ids: Set<string>; inferredIds: string[]; name?: string } {
    const id = (typeof chat === 'string' ? chat : chat.chatId).trim();
    const openId = (typeof chat === 'string' ? undefined : chat.openChatId?.trim()) || this.canonicalChatId(id);
    const rawName = typeof chat === 'string' ? undefined : chat.name.trim();
    const name = (rawName && rawName !== id && rawName !== openId ? rawName
      : this.chatName(id) ?? (!isChatId(id) && id !== '*' ? id : undefined))?.toLowerCase();
    const ids = new Set([id, openId]);
    const inferredIds: string[] = [];
    if (!name || ids.size > 1) return { ids, inferredIds, name };

    const cachedIdsForName = [...this.chatNamesMap].filter(([, label]) => label.toLowerCase() === name)
      .map(([key]) => this.canonicalChatId(key));
    if (!isChatId(id)) {
      const canonical = new Set(cachedIdsForName);
      if (canonical.size === 1) inferredIds.push(...canonical);
      return { ids, inferredIds, name };
    }

    // Display names only bridge the two ID formats, and only when no known
    // duplicate name or explicit pairing contradicts the match.
    const open = id.startsWith('oc_');
    const aliases = new Set(this.chatAliasesMap.values());
    if (aliases.has(id) || cachedIdsForName.some(key => key !== id && key.startsWith('oc_') === open)) {
      return { ids, inferredIds, name };
    }
    const candidates = new Set(cachedIdsForName.filter(key => key.startsWith('oc_') !== open));
    if (candidates.size === 1) {
      const [candidate] = candidates;
      if (candidate && !aliases.has(candidate)) inferredIds.push(candidate);
    }
    return { ids, inferredIds, name };
  }

  private matchingChatPolicies(chat: string | ChatAddress): Array<[string, ChatPolicyOverride]> {
    if (!this.chatPoliciesMap.size) return [];
    const { ids, inferredIds, name } = this.chatPolicyAddress(chat);
    const names: Array<[string, ChatPolicyOverride]> = [];
    const bridged: Array<[string, ChatPolicyOverride]> = [];
    const exact: Array<[string, ChatPolicyOverride]> = [];
    for (const [key, policy] of this.chatPoliciesMap) {
      const canonical = this.canonicalChatId(key);
      if (ids.has(key) || ids.has(canonical)) {
        exact.push([key, policy]);
      } else if (name && !isChatId(key) && key.toLowerCase() === name) {
        names.push([key, policy]);
      } else if (inferredIds.includes(canonical)) {
        bridged.push([key, policy]);
      }
    }
    return [...names, ...(exact.length === 0 && bridged.length === 1 ? bridged : []), ...exact];
  }

  private indexChatName(chat: ChatAddress): void {
    if (chat.openChatId) this.indexChatAlias(chat.chatId, chat.openChatId);
    const name = chat.name?.trim();
    if (!name) return;
    if (chat.chatId && name !== chat.chatId) this.setChatName(chat.chatId, name);
    if (chat.openChatId && name !== chat.openChatId) this.setChatName(chat.openChatId, name);
  }

  private indexChatAlias(id: string, openId: string): void {
    if (!/^\d{8,}$/.test(id) || !openId.startsWith('oc_')) return;
    this.chatAliasesMap.delete(id);
    this.chatAliasesMap.set(id, openId);
    while (this.chatAliasesMap.size > MAX_CHAT_NAMES) {
      const oldest = this.chatAliasesMap.keys().next().value;
      if (oldest === undefined) break;
      this.chatAliasesMap.delete(oldest);
    }
    const numericPolicy = this.chatPoliciesMap.get(id);
    if (!numericPolicy) return;
    const openPolicy = this.chatPoliciesMap.get(openId);
    const policy = { ...numericPolicy, ...openPolicy };
    if (numericPolicy.delivery === 'draft') policy.delivery = 'draft';
    const legacy = policy.delivery === openPolicy?.delivery && openPolicy?.delivery
      ? this.legacyChatRules.has(openId) : this.legacyChatRules.has(id);
    this.chatPoliciesMap.delete(id);
    this.legacyChatRules.delete(id);
    this.chatPoliciesMap.set(openId, policy);
    if (legacy) this.legacyChatRules.add(openId);
    else this.legacyChatRules.delete(openId);
  }

  private setChatName(id: string, name: string): void {
    const previous = this.chatNamesMap.get(id);
    this.chatNamesMap.delete(id);
    this.chatNamesMap.set(id, name);
    if (previous && previous !== name) {
      const history = this.chatNameHistoryMap.get(id) ?? [];
      if (!history.includes(previous)) {
        this.chatNameHistoryMap.set(id, [previous, ...history].slice(0, MAX_CHAT_NAME_HISTORY));
      }
    }
    while (this.chatNamesMap.size > MAX_CHAT_NAMES) {
      const oldest = this.chatNamesMap.keys().next().value;
      if (oldest === undefined) break;
      this.chatNamesMap.delete(oldest);
      this.chatNameHistoryMap.delete(oldest);
    }
  }

  /** Every name a chat ID has been observed under: current plus rename history. */
  private knownChatNames(id: string, current?: string): string[] {
    const names = new Set<string>();
    const now = current?.trim() || this.chatNamesMap.get(id);
    if (now) names.add(now);
    for (const name of this.chatNameHistoryMap.get(id) ?? []) names.add(name);
    return [...names];
  }

  /**
   * Resolve a wire chat to its stable open-platform ID when the gateway omits it.
   * Explicit aliases win; otherwise bridge a legacy `oc_` rule to the numeric web ID
   * through shared current/historical names. A unique candidate is learned as an alias so
   * later renames match by ID. Ambiguous same-name groups are never bridged.
   */
  resolveChatIdentity<T extends ChatAddress>(chat: T): T {
    const chatId = chat.chatId;
    if (!chatId) return chat;
    if (chat.openChatId) {
      this.indexChatAlias(chatId, chat.openChatId);
      return chat;
    }
    const explicit = this.chatAliasesMap.get(chatId);
    if (explicit) return { ...chat, openChatId: explicit } as T;
    const known = new Set(this.knownChatNames(chatId, chat.name).map(name => name.toLowerCase()));
    if (!known.size) return chat;
    const candidates = new Set<string>();
    for (const [id, name] of this.chatNamesMap) {
      if (id.startsWith('oc_') && name && known.has(name.toLowerCase())) candidates.add(id);
    }
    if (candidates.size === 1) {
      const [openId] = [...candidates];
      if (openId && !this.chatAliasesMap.has(chatId)) {
        this.indexChatAlias(chatId, openId);
        this.scheduleSave();
        return { ...chat, openChatId: openId } as T;
      }
    }
    return chat;
  }

  rememberChat(chat: Pick<LarkChatSummary, 'chatId' | 'openChatId' | 'name'>): void {
    this.indexChatName(chat);
    this.saveViewChange();
  }

  chatName(id: string): string | undefined {
    const cached = this.chatNamesMap.get(id);
    if (cached) return cached;
    const recent = this.recentChatsList.find(c => c.chatId === id || c.openChatId === id);
    if (recent?.name && recent.name !== id) return recent.name;
    return undefined;
  }

  markSeen(messageId: string): boolean {
    if (this.seenSet.has(messageId)) return false;
    this.seenSet.add(messageId);
    while (this.seenSet.size > MAX_SEEN_IDS) {
      const oldest = this.seenSet.values().next().value;
      if (oldest === undefined) break;
      this.seenSet.delete(oldest);
    }
    this.scheduleSave();
    return true;
  }

  sentIds(): ReadonlySet<string> {
    return this.sentSet;
  }

  sentCids(): ReadonlySet<string> {
    return this.sentCidSet;
  }

  markSent(messageId: string): void {
    if (!messageId) return;
    this.sentSet.add(messageId);
    this.seenSet.add(messageId);
    while (this.sentSet.size > MAX_SENT_IDS) {
      const oldest = this.sentSet.values().next().value;
      if (oldest === undefined) break;
      this.sentSet.delete(oldest);
    }
    this.scheduleSave();
  }

  markSentCid(cid: string): void {
    if (!cid) return;
    this.sentCidSet.add(cid);
    while (this.sentCidSet.size > MAX_SENT_CIDS) {
      const oldest = this.sentCidSet.values().next().value;
      if (oldest === undefined) break;
      this.sentCidSet.delete(oldest);
    }
    this.scheduleSave();
  }

  getThreadSession(threadAddressKey: string): string | undefined {
    return this.threadSessionsMap.get(threadAddressKey);
  }

  setThreadSession(threadAddressKey: string, sessionId: string): void {
    this.threadSessionsMap.delete(threadAddressKey);
    this.threadSessionsMap.set(threadAddressKey, sessionId);
    while (this.threadSessionsMap.size > MAX_THREAD_SESSIONS) {
      const oldest = this.threadSessionsMap.keys().next().value;
      if (oldest === undefined) break;
      this.threadSessionsMap.delete(oldest);
    }
    this.scheduleSave();
  }

  deleteThreadSession(threadAddressKey: string): void {
    if (this.threadSessionsMap.delete(threadAddressKey)) this.scheduleSave();
  }

  deleteThreadSessionBindings(key: string): void {
    const prefix = `${key}:executor:`;
    let changed = false;
    for (const address of this.threadSessionsMap.keys()) {
      if (address === key || address.startsWith(prefix)) changed = this.threadSessionsMap.delete(address) || changed;
    }
    if (changed) this.scheduleSave();
  }

  setRecentChats(chats: LarkChatSummary[], options: { replace?: boolean } = {}): void {
    const byKey = new Map<string, LarkChatSummary>();
    const add = (chat: LarkChatSummary) => {
      const key = chat.openChatId || chat.chatId;
      if (!key || byKey.has(key)) return;
      byKey.set(key, chat);
    };
    for (const chat of chats) add(chat);
    if (!options.replace) {
      for (const chat of this.recentChatsList) {
        if (byKey.size >= MAX_RECENT_CHATS) break;
        add(chat);
      }
    }
    const recent = [...byKey.values()].slice(0, MAX_RECENT_CHATS);
    if (isDeepStrictEqual(this.recentChatsList, recent)) return;
    this.recentChatsList = recent;
    for (const chat of this.recentChatsList) this.indexChatName(chat);
    this.saveViewChange();
  }

  recentChats(): readonly LarkChatSummary[] {
    return this.recentChatsList;
  }

  saveDraft(draft: PendingDraft): void {
    this.pruneExpiredDrafts();
    this.draftsMap.set(draft.id, draft);
    while (this.draftsMap.size > MAX_DRAFTS) {
      const oldest = this.draftsMap.keys().next().value;
      if (oldest === undefined) break;
      this.draftsMap.delete(oldest);
    }
    this.saveViewChange();
  }

  getDraft(id: string): PendingDraft | undefined {
    this.pruneExpiredDrafts();
    return this.draftsMap.get(id);
  }

  updateDraftAnswer(id: string, answer: string): PendingDraft | undefined {
    const draft = this.getDraft(id);
    if (!draft) return undefined;
    const updated = { ...draft, answer };
    this.draftsMap.set(id, updated);
    this.saveViewChange();
    return updated;
  }

  deleteDraft(id: string): boolean {
    const removed = this.draftsMap.delete(id);
    if (removed) this.saveViewChange();
    return removed;
  }

  listDrafts(): PendingDraft[] {
    this.pruneExpiredDrafts();
    return [...this.draftsMap.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  recentAudits(): readonly AuditEntry[] {
    return this.recentAuditsList;
  }

  async recordAudit(entry: AuditEntry): Promise<void> {
    this.recentAuditsList = [entry, ...this.recentAuditsList].slice(0, MAX_AUDIT_CACHE);
    this.onStateChange?.();
    if (!this.auditFile) return;
    await appendFile(this.auditFile, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 }).catch(() => undefined);
  }

  async flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    await this.writeNow();
  }

  private pruneExpiredDrafts(): void {
    const now = Date.now();
    let changed = false;
    for (const [id, draft] of this.draftsMap) {
      if (Date.parse(draft.expiresAt) <= now) {
        this.draftsMap.delete(id);
        changed = true;
      }
    }
    if (changed) this.saveViewChange();
  }

  private saveViewChange(): void {
    this.scheduleSave();
    this.onStateChange?.();
  }

  private scheduleSave(): void {
    if (!this.stateFile || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.writeNow().catch(() => undefined);
    }, 300);
    this.saveTimer.unref?.();
  }

  private writeNow(): Promise<void> {
    if (!this.stateFile) return Promise.resolve();
    const payload: PersistedState = {
      version: 3,
      seenIds: [...this.seenSet],
      sentIds: [...this.sentSet],
      sentCids: [...this.sentCidSet],
      drafts: [...this.draftsMap.values()],
      recentChats: this.recentChatsList,
      threadSessions: Object.fromEntries(this.threadSessionsMap),
      chatPolicies: Object.fromEntries(this.chatPoliciesMap),
      ...(this.globalRoutesList.length ? { routes: this.globalRoutesList } : {}),
      ...(this.chatNamesMap.size ? { chatNames: Object.fromEntries(this.chatNamesMap) } : {}),
      ...(this.chatAliasesMap.size ? { chatAliases: Object.fromEntries(this.chatAliasesMap) } : {}),
      ...(this.chatNameHistoryMap.size ? { chatNameHistory: Object.fromEntries(this.chatNameHistoryMap) } : {}),
      ...(this.allowedChatsList !== undefined ? { allowedChats: this.allowedChatsList } : {}),
      ...(this.legacyChatRules.size ? { legacyChatRules: [...this.legacyChatRules] } : {}),
      ...(this.legacyRulesSeeded ? { legacyRulesSeeded: true } : {}),
    };
    const tmp = `${this.stateFile}.tmp`;
    const write = this.saving.then(async () => {
      await writeFile(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
      await rename(tmp, this.stateFile);
    });
    this.saving = write.catch(() => undefined);
    return write;
  }
}
