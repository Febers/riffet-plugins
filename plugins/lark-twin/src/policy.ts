import type { TwinStore } from './store.js';
import { mergeTriggerRoutes, type ChatPolicy, type LarkChatSummary, type TriggerRoute, type TwinSettings } from './types.js';

export function resolveEffectiveChatPolicy(
  chat: Pick<LarkChatSummary, 'chatId' | 'openChatId' | 'name' | 'chatType'>,
  settings: TwinSettings,
  store: Pick<TwinStore, 'getChatPolicy' | 'chatDelivery'> & { getRoutes?: () => TriggerRoute[] },
): ChatPolicy {
  const policy = store.getChatPolicy(chat);
  const target = policy?.executor;
  const executor = target
    ? { ...(settings.executor.projectId ? { projectId: settings.executor.projectId } : {}), ...target }
    : settings.executor;
  const directMessageAutoSend = chat.chatType === 'p2p' && settings.directMessageAutoSend;
  const delivery = store.chatDelivery(chat, settings, directMessageAutoSend);
  const contextMessages = policy?.contextMessages ?? settings.contextMessages;
  const routes = mergeTriggerRoutes(store.getRoutes?.(), policy?.routes);
  return {
    delivery: delivery ?? (directMessageAutoSend ? 'auto' : settings.defaultDelivery),
    streamMode: policy?.streamMode ?? settings.streamMode,
    executor,
    executorType: policy?.executor ? (executor.memberId ? 'member' : 'agent') : settings.executorType,
    sessionStrategy: policy?.sessionStrategy ?? settings.sessionStrategy,
    customPrompt: policy?.customPrompt ?? settings.customPrompt,
    replyStyle: policy?.replyStyle ?? settings.replyStyle,
    replySignature: policy?.replySignature ?? settings.replySignature,
    contextMessages: Number.isFinite(contextMessages)
      ? Math.max(0, Math.min(30, Math.trunc(contextMessages))) : settings.contextMessages,
    prefixes: policy?.prefixes ?? settings.prefixes,
    routes,
    triggerOnAtMe: policy?.triggerOnAtMe ?? settings.triggerOnAtMe,
    triggerOnSelfMention: policy?.triggerOnSelfMention ?? settings.triggerOnSelfMention,
    atMeAllowedSenders: policy?.atMeAllowedSenders ?? settings.atMeAllowedSenders,
  };
}
