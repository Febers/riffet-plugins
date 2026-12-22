import type { DeliveryMode, LarkUserMessage } from './types.js';

export interface ParsedTrigger {
  /** Which configured prefix matched. */
  prefix: string;
  /** Optional one-shot delivery override: `!` forces auto-send, `?` forces inbox draft approval. */
  override?: DeliveryMode;
  /** The stripped instruction to hand to Riffet (may be a core `/command` like `/new` or `/status`). */
  prompt: string;
}

const WORD_END = /[A-Za-z0-9_]$/;
const WORD_START = /^[A-Za-z0-9_]/;
/** At least one letter, digit, or CJK character (rejects bare punctuation like `!!!` or `!?`). */
const HAS_MEANINGFUL_CHAR = /[\p{L}\p{N}]/u;
const STOP_COMMAND = /^\/(?:stop|停止|停)$/i;

function normalizeStopCommand(prompt: string): string {
  return STOP_COMMAND.test(prompt) ? '/stop' : prompt;
}

/**
 * Matches user-configured trigger prefixes such as `/ai`, `!ai`, `!`, `#`, `ai:`, `替身：`.
 *
 * Rules designed for high precision and low accidental firing in real chats:
 * - Longer prefixes are tried first so `!ai hello` matches `!ai`, not `!`.
 * - Word-ending prefixes (`/ai`, `!ai`) require whitespace or a modifier (`!`/`?`) + whitespace
 *   after the prefix, so `/airbnb` or `!aigc` never trigger.
 * - Symbol/CJK-ending prefixes (`!`, `#`, `ai:`, `替身：`) accept either immediate text (`!总结`)
 *   or whitespace (`! 总结`), plus `!!` (force auto-send) / `!?` (force draft).
 * - Repeated identical symbols of length >= 3 (`!!!太棒了`) are ignored as emphatic punctuation.
 * - Word prefixes accept empty instructions. Pure-symbol prefixes require meaningful text.
 */
export function parseTrigger(rawText: string, prefixes: readonly string[]): ParsedTrigger | undefined {
  const text = rawText.trim();
  if (!text) return undefined;
  if (STOP_COMMAND.test(text) || /^\/(?:new|status)$/i.test(text)) {
    return { prefix: '', prompt: normalizeStopCommand(text) };
  }

  const sorted = [...new Set(prefixes.map(item => item.trim()).filter(Boolean))]
    .sort((left, right) => right.length - left.length);

  for (const prefix of sorted) {
    const isWordEnding = WORD_END.test(prefix);
    const matchedPrefix = isWordEnding
      ? text.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()
      : text.startsWith(prefix);
    if (!matchedPrefix) continue;

    let rest = text.slice(prefix.length);
    let override: DeliveryMode | undefined;

    if (isWordEnding) {
      if (rest.startsWith('!') || rest.startsWith('?')) {
        const mod = rest[0];
        const afterMod = rest.slice(1);
        if (afterMod.length > 0 && !/^\s/.test(afterMod)) continue;
        override = mod === '!' ? 'auto' : 'draft';
        rest = afterMod;
      } else if (rest.length > 0 && !/^\s/.test(rest)) {
        // Prevent `/airbnb` or `!aigc` from matching `/ai` or `!ai`.
        continue;
      }
    } else {
      // Guard against emphatic punctuation like `!!!太强了` or `???什么情况` for single-char symbol prefixes.
      const lastChar = prefix[prefix.length - 1]!;
      if (prefix.length === 1 && rest.startsWith(lastChar + lastChar)) {
        continue;
      }
      if (rest.startsWith('!') && !rest.startsWith('!!')) {
        override = 'auto';
        rest = rest.slice(1);
      } else if (rest.startsWith('?') && !rest.startsWith('??')) {
        override = 'draft';
        rest = rest.slice(1);
      } else if (WORD_START.test(prefix) && rest.length > 0 && WORD_START.test(rest)) {
        continue;
      }
    }

    const prompt = rest.trim();
    if (!prompt && !HAS_MEANINGFUL_CHAR.test(prefix)) return undefined;
    // Allow core channel slash commands like `/ai /status`, `! /new`, or `/` as well as normal instructions.
    if (prompt && prompt !== '/' && !/^\/[a-z]+(?:\s|$)/i.test(prompt) && !HAS_MEANINGFUL_CHAR.test(prompt)) {
      return undefined;
    }

    return { prefix, ...(override ? { override } : {}), prompt: normalizeStopCommand(prompt) };
  }

  return undefined;
}

function stripSelfMention(text: string, names: readonly string[]): string {
  for (const name of names) {
    if (!name) continue;
    const mention = `@${name}`;
    const next = text[mention.length];
    if (text.startsWith(mention) && (!next || /[\s\u200b]/.test(next))) {
      return text.slice(mention.length).replace(/^[\s\u200b]+/, '');
    }
  }
  return text;
}

/** Text can strip a display name only after the message identifies the mention structurally. */
export function parseSelfTrigger(
  message: Pick<LarkUserMessage, 'text' | 'sender' | 'atUserIds' | 'atMe'>,
  prefixes: readonly string[],
  selfId: string,
  triggerOnSelfMention: boolean,
): ParsedTrigger | undefined {
  if (!selfId || message.sender.id !== selfId) return undefined;
  const selfMention = triggerOnSelfMention && (message.atUserIds?.includes(selfId) || message.atMe === true);
  if (!selfMention) return parseTrigger(message.text, prefixes);

  const names = [message.sender.name, selfId];
  const text = stripSelfMention(message.text.trim(), names);
  const parsed = parseTrigger(text, prefixes);
  if (parsed) return { ...parsed, prompt: normalizeStopCommand(stripSelfMention(parsed.prompt, names)) };
  if (!text || text === '/' || HAS_MEANINGFUL_CHAR.test(text)) {
    return { prefix: '', prompt: normalizeStopCommand(text) };
  }
  return undefined;
}

/** Only strip a unique, exact member name followed by whitespace and an instruction. */
export function resolveMemberRoute(prompt: string, members: readonly { id: string; name: string }[]): {
  prompt: string; memberId?: string;
} {
  if (!prompt.startsWith('@')) return { prompt };
  const matches = members.filter(({ name }) =>
    name && prompt.startsWith(`@${name}`) && /\s/.test(prompt[name.length + 1] ?? ''),
  ).sort((a, b) => b.name.length - a.name.length);
  const first = matches[0];
  if (!first || matches[1]?.name === first.name) return { prompt };
  const rest = prompt.slice(first.name.length + 1).trim();
  return rest ? { prompt: rest, memberId: first.id } : { prompt };
}
