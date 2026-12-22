import type { LarkChatSummary, LarkUserMessage, ReplyStyle, SelfIdentity } from '../types.js';

export interface ReplyAsUserInput {
  chatId: string;
  /** Direct message being replied to (parent). */
  replyToMessageId?: string;
  /** Thread root message ID when replying inside an existing thread/topic. */
  rootMessageId?: string;
  inThread: boolean;
  replyStyle?: ReplyStyle;
  /** Quote the original message even if the transport classifies its chat as a topic group. */
  forceQuote?: boolean;
  chatMode?: 'p2p' | 'group' | 'topic';
  markdown: string;
  idempotencyKey?: string;
  /** Stable client message ID for Web gateway deduplication and self-echo exclusion. */
  cid?: string;
}

export interface ReplyAsUserResult {
  messageId: string;
}

export class TransportError extends Error {
  constructor(
    message: string,
    readonly options: {
      missingScopes?: string[];
      hint?: string;
      retryable?: boolean;
      /** True when the remote server may already have accepted and delivered the message. */
      uncertain?: boolean;
    } = {},
  ) {
    super(message);
    this.name = 'TransportError';
  }
}

export interface LarkUserTransport {
  readonly kind: string;
  readonly supportsRemoveReaction?: boolean;
  readonly supportsEditMessage?: boolean;
  readonly supportsRecallMessage?: boolean;
  whoami(): Promise<SelfIdentity>;
  listActiveChats(limit: number): Promise<LarkChatSummary[]>;
  searchChats?(query: string): Promise<LarkChatSummary[]>;
  getChatInfo?(chatId: string): Promise<LarkChatSummary | undefined>;
  listRecentMessages(
    chat: Pick<LarkChatSummary, 'chatId' | 'name' | 'chatType'>,
    limit: number,
    options?: { beforePosition?: number },
  ): Promise<LarkUserMessage[]>;
  getMessageById?(messageId: string): Promise<LarkUserMessage | undefined>;
  replyAsUser(input: ReplyAsUserInput): Promise<ReplyAsUserResult>;
  editMessage?(input: { chatId: string; messageId: string; markdown: string }): Promise<void>;
  recallMessage?(input: { chatId: string; messageId: string }): Promise<void>;
  addReaction(messageId: string, emojiType: string): Promise<string | undefined>;
  removeReaction(messageId: string, reactionId: string): Promise<void>;
}
