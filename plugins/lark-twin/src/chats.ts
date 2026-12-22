import { isChatAllowed } from './guard.js';
import { resolveEffectiveChatPolicy } from './policy.js';
import type { TwinStore } from './store.js';
import type { ChatPolicy, ChatPolicyOverride, LarkChatSummary, TwinSettings } from './types.js';

type ChatSummary = Pick<LarkChatSummary, 'chatId' | 'openChatId' | 'name' | 'chatType' | 'chatMode'>;

export interface ConsoleChat extends ChatSummary {
  chatKey: string;
  listened: boolean;
  explicitRule: boolean;
  ruleKind?: 'keyword' | 'all';
  override?: ChatPolicyOverride;
  effective: ChatPolicy;
}

export function findChat(store: TwinStore, key: string): ChatSummary {
  const recent = store.recentChats();
  const openChatId = store.openChatId(key);
  const exact = recent.find(chat =>
    chat.chatId === key || chat.openChatId === key
    || (openChatId !== undefined && openChatId === store.openChatId(chat.chatId)),
  );
  if (exact) return { ...exact, openChatId: exact.openChatId ?? store.openChatId(exact.chatId) };
  return {
    chatId: key,
    ...(openChatId ? { openChatId } : {}),
    name: store.chatName(key) || key,
    chatType: 'group',
    chatMode: 'group',
  };
}

function chatKey(chat: ChatSummary): string {
  return chat.openChatId || chat.chatId;
}

export function chatWatchKeys(store: TwinStore, key: string): string[] {
  const target = chatKey(findChat(store, key));
  return store.allowedChats().filter(rule => chatKey(findChat(store, rule)) === target);
}

export function listConsoleChats(store: TwinStore, settings: TwinSettings, recentIds: ReadonlySet<string>): ConsoleChat[] {
  const watched = new Set(settings.allowedChats.map(rule => chatKey(findChat(store, rule))));
  const discovered = new Set(store.recentChats().map(chat => chat.chatId));
  const keys = [
    ...settings.allowedChats,
    ...discovered,
    ...Object.keys(store.listChatPolicies()),
  ];
  const chats = new Map<string, ConsoleChat>();
  for (const key of keys) {
    const { chatId, openChatId, name, chatType, chatMode } = findChat(store, key);
    const chat = { chatId, openChatId, name, chatType, chatMode };
    const canonical = chatKey(chat);
    if (!chats.has(canonical)) {
      chats.set(canonical, {
        ...chat,
        chatKey: canonical,
        listened: isChatAllowed(chat, settings, recentIds, rule => store.chatName(rule)),
        explicitRule: watched.has(canonical),
        ...(!discovered.has(chatId) && !openChatId && !/^\d{8,}$/.test(chatId)
          ? { ruleKind: chatId === '*' ? 'all' : 'keyword' } : {}),
        override: store.getChatPolicy(chat),
        effective: resolveEffectiveChatPolicy(chat, settings, store),
      });
    }
  }
  return [...chats.values()];
}
