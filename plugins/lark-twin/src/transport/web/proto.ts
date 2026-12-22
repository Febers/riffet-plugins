import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { gunzipSync, inflateSync } from 'node:zlib';
import { markdownToRichText } from './markdown.js';
import { ProtoReader, ProtoWriter, WIRE_BYTES, WIRE_VARINT } from './wire.js';

const CID_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
const REQ_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const MAX_DECOMPRESSED_BYTES = 8 * 1024 * 1024;
const MAX_RICH_TEXT_DEPTH = 32;
const MAX_RICH_TEXT_CHARS = 64 * 1024;

function encodeId(bytes: Uint8Array, alphabet: string): string {
  let out = '';
  for (const byte of bytes) out += alphabet[byte % alphabet.length];
  return out;
}

export function generateAccessKey(input: string): string {
  return createHash('md5').update(input, 'utf8').digest('hex');
}

export function generateRequestId(): string {
  return encodeId(randomBytes(10), REQ_ALPHABET);
}

export function generateRequestCid(seed?: string): string {
  const bytes = seed === undefined
    ? randomBytes(10)
    : createHash('sha256').update(seed, 'utf8').digest().subarray(0, 10);
  return encodeId(bytes, CID_ALPHABET);
}

export function generateLongRequestId(): string {
  return randomUUID();
}

export interface LarkFrame {
  seqid?: string;
  logid?: string;
  service?: number;
  method?: number;
  payloadEncoding?: string;
  payloadType?: string;
  payload?: Buffer;
}

export interface LarkPacket {
  sid?: string;
  payloadType?: number;
  cmd?: number;
  status?: number;
  payload?: Buffer;
  cid?: string;
  command?: number;
  compactedSids?: number[];
}

export interface DecodedFrame {
  frame: LarkFrame;
  packet?: LarkPacket;
  json?: unknown;
}

export interface LarkIncomingMessage {
  messageId: string;
  type: number;
  fromId: string;
  fromType: number;
  status: number;
  chatId: string;
  chatType: number;
  createTime: number;
  content: string;
  rootId: string;
  parentId: string;
  threadId: string;
  position: number;
  cid: string;
  atUserIds: string[];
  atMe: boolean;
}

export interface LarkChatInfo {
  id: string;
  openChatId?: string;
  name: string;
  type: number;
  chatMode: number;
  userCount: number;
  memberCount: number;
  lastMessagePosition: number;
  avatarUrl: string;
}

export interface LarkChatterInfo {
  id: string;
  name: string;
  avatarUrl: string;
  email: string;
}

export interface LarkFeedCard {
  id: string;
  type: number;
  updateTime: number;
  parentCardId: string;
}

const FEISHU_CDN_QUERY = '~?image_size=noop&cut_type=&quality=&format=image&sticker_format=.webp';

export function normalizeAvatarUrl(url: string): string {
  if (!url) return '';
  const secure = url.startsWith('http://') ? `https://${url.slice(7)}` : url;
  const origin = /^https:\/\/p\d+\.pstatp\.com\/origin\/([^?#]+)(?:\?.*)?$/.exec(secure);
  return origin ? `https://s1-imfile.feishucdn.com/static-resource/v1/${origin[1]}${FEISHU_CDN_QUERY}` : secure;
}

function decodeImageUrl(buf: Buffer): string {
  const r = new ProtoReader(buf);
  let url = '';
  let secureUrl = '';
  while (!r.done) {
    const tag = r.readTag();
    if (!tag) break;
    if (tag.field === 2 && tag.wire === WIRE_BYTES) {
      if (!url) url = r.readString();
      else r.readBytes();
    } else if (tag.field === 6 && tag.wire === WIRE_BYTES) {
      if (!secureUrl) secureUrl = r.readString();
      else r.readBytes();
    } else {
      r.skip(tag.wire);
    }
  }
  return normalizeAvatarUrl(secureUrl || url);
}

export function encodePacket(packet: LarkPacket): Buffer {
  const w = new ProtoWriter();
  if (packet.sid) w.string(1, packet.sid);
  if (packet.payloadType !== undefined) w.varint(2, packet.payloadType);
  if (packet.cmd !== undefined) w.varint(3, packet.cmd);
  if (packet.status !== undefined) w.varint(4, packet.status);
  if (packet.payload?.length) w.bytes(5, packet.payload);
  if (packet.cid) w.string(6, packet.cid);
  if (packet.command !== undefined) w.varint(11, packet.command);
  return w.finish();
}

export function decodePacket(raw: Uint8Array): LarkPacket {
  const r = new ProtoReader(raw);
  const out: LarkPacket = {};
  const compacted: number[] = [];
  while (!r.done) {
    const tag = r.readTag();
    if (!tag) break;
    if (tag.field === 1 && tag.wire === WIRE_BYTES) out.sid = r.readString();
    else if (tag.field === 2 && tag.wire === WIRE_VARINT) out.payloadType = r.readInt32();
    else if (tag.field === 3 && tag.wire === WIRE_VARINT) out.cmd = r.readInt32();
    else if (tag.field === 4 && tag.wire === WIRE_VARINT) out.status = r.readUint32();
    else if (tag.field === 5 && tag.wire === WIRE_BYTES) out.payload = r.readBytes();
    else if (tag.field === 6 && tag.wire === WIRE_BYTES) out.cid = r.readString();
    else if (tag.field === 11 && tag.wire === WIRE_VARINT) out.command = r.readInt32();
    else if (tag.field === 13 && tag.wire === WIRE_BYTES) compacted.push(...r.readPackedInt32s());
    else if (tag.field === 13 && tag.wire === WIRE_VARINT) compacted.push(r.readInt32());
    else r.skip(tag.wire);
  }
  if (compacted.length) out.compactedSids = compacted;
  return out;
}

export function encodeFrame(packet: LarkPacket): Buffer {
  const packetBytes = encodePacket(packet);
  const seconds = Math.floor(Date.now() / 1000);
  const w = new ProtoWriter();
  w.varint(1, seconds)
    .varint(2, seconds)
    .varint(3, 1)
    .varint(4, 1)
    .message(5, h => {
      h.string(1, 'x-request-time').string(2, String(Date.now()));
    })
    .string(7, 'pb')
    .bytes(8, packetBytes);
  return w.finish();
}

export function decodeFrame(raw: Buffer): DecodedFrame {
  const r = new ProtoReader(raw);
  const frame: LarkFrame = {};
  while (!r.done) {
    const tag = r.readTag();
    if (!tag) break;
    if (tag.field === 1 && tag.wire === WIRE_VARINT) frame.seqid = r.readUint64String();
    else if (tag.field === 2 && tag.wire === WIRE_VARINT) frame.logid = r.readUint64String();
    else if (tag.field === 3 && tag.wire === WIRE_VARINT) frame.service = r.readInt32();
    else if (tag.field === 4 && tag.wire === WIRE_VARINT) frame.method = r.readInt32();
    else if (tag.field === 6 && tag.wire === WIRE_BYTES) frame.payloadEncoding = r.readString();
    else if (tag.field === 7 && tag.wire === WIRE_BYTES) frame.payloadType = r.readString();
    else if (tag.field === 8 && tag.wire === WIRE_BYTES) frame.payload = r.readBytes();
    else r.skip(tag.wire);
  }
  const encoding = (frame.payloadEncoding ?? '').toLowerCase();
  const payload = frame.payload ?? Buffer.alloc(0);
  if (encoding === 'json') {
    try {
      return { frame, json: JSON.parse(payload.toString('utf8')) };
    } catch {
      return { frame };
    }
  }
  let uncompressed = payload;
  if (encoding === 'gzip' || (!encoding && payload[0] === 0x1f && payload[1] === 0x8b)) {
    uncompressed = gunzipSync(payload, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
  } else if (encoding === 'deflate' || encoding === 'zlib') {
    uncompressed = inflateSync(payload, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
  }
  return { frame, packet: decodePacket(uncompressed) };
}

export function encodeAckPacket(sid: string): Buffer {
  return encodeFrame({ sid, payloadType: 1, cmd: 1, payload: Buffer.from([0x08, 0x00]) });
}

export function encodeHeartbeatPacket(): Buffer {
  return encodeFrame({ payloadType: 1, cmd: 4 });
}

export function encodePullSidsRequest(sids: string[]): Buffer {
  const w = new ProtoWriter();
  for (const sid of sids) w.string(1, sid);
  return w.finish();
}

export function decodePullSidsResponse(payload: Buffer): LarkPacket[] {
  const r = new ProtoReader(payload);
  const out: LarkPacket[] = [];
  while (!r.done) {
    const tag = r.readTag();
    if (!tag) break;
    if (tag.field === 1 && tag.wire === WIRE_BYTES) {
      const entry = new ProtoReader(r.readBytes());
      let packet: LarkPacket | undefined;
      while (!entry.done) {
        const et = entry.readTag();
        if (!et) break;
        if (et.field === 2 && et.wire === WIRE_BYTES) packet = decodePacket(entry.readBytes());
        else entry.skip(et.wire);
      }
      if (packet) out.push(packet);
    } else {
      r.skip(tag.wire);
    }
  }
  return out;
}

export function encodePullChatsRequest(chatIds: string[]): Buffer {
  const w = new ProtoWriter();
  for (const id of chatIds) w.string(1, id);
  return w.finish();
}

function decodeChatEntity(buf: Buffer, fallbackId: string): LarkChatInfo {
  const r = new ProtoReader(buf);
  const chat: LarkChatInfo = {
    id: fallbackId,
    name: '',
    type: 0,
    chatMode: 0,
    userCount: 0,
    memberCount: 0,
    lastMessagePosition: 0,
    avatarUrl: '',
  };
  let miniAvatar = '';
  while (!r.done) {
    const tag = r.readTag();
    if (!tag) break;
    if (tag.field === 1 && tag.wire === WIRE_BYTES) chat.id = r.readString() || fallbackId;
    else if (tag.field === 2 && tag.wire === WIRE_VARINT) chat.type = r.readInt32();
    else if (tag.field === 4 && tag.wire === WIRE_BYTES) chat.name = r.readString();
    else if (tag.field === 5 && tag.wire === WIRE_BYTES) chat.avatarUrl = decodeImageUrl(r.readBytes());
    else if (tag.field === 12 && tag.wire === WIRE_VARINT) chat.memberCount = r.readInt32();
    else if (tag.field === 15 && tag.wire === WIRE_VARINT) chat.lastMessagePosition = r.readInt32();
    else if (tag.field === 16 && tag.wire === WIRE_VARINT) chat.userCount = r.readInt32();
    else if (tag.field === 39 && tag.wire === WIRE_VARINT) chat.chatMode = r.readInt32();
    else if (tag.field === 52 && tag.wire === WIRE_BYTES) miniAvatar = decodeImageUrl(r.readBytes());
    else if (tag.field === 134 && tag.wire === WIRE_BYTES) {
      const openChatId = r.readString();
      if (openChatId) chat.openChatId = openChatId;
    } else {
      r.skip(tag.wire);
    }
  }
  if (!chat.avatarUrl && miniAvatar) chat.avatarUrl = miniAvatar;
  return chat;
}

export function decodeChatsResponse(payload: Buffer): LarkChatInfo[] {
  const r = new ProtoReader(payload);
  const out: LarkChatInfo[] = [];
  while (!r.done) {
    const tag = r.readTag();
    if (!tag) break;
    if (tag.field === 1 && tag.wire === WIRE_BYTES) {
      const entry = new ProtoReader(r.readBytes());
      let key = '';
      let valueBuf: Buffer | undefined;
      while (!entry.done) {
        const et = entry.readTag();
        if (!et) break;
        if (et.field === 1 && et.wire === WIRE_BYTES) key = entry.readString();
        else if (et.field === 2 && et.wire === WIRE_BYTES) valueBuf = entry.readBytes();
        else entry.skip(et.wire);
      }
      if (valueBuf) {
        const chat = decodeChatEntity(valueBuf, key);
        if (chat.id) out.push(chat);
      }
    } else {
      r.skip(tag.wire);
    }
  }
  return out;
}

export function encodePullChattersRequest(chatterIds: string[]): Buffer {
  const w = new ProtoWriter();
  for (const id of chatterIds) w.string(1, id);
  w.bool(2, true);
  return w.finish();
}

function decodeChatterEntity(buf: Buffer, fallbackId: string): LarkChatterInfo {
  const r = new ProtoReader(buf);
  let id = fallbackId;
  let name = '';
  let enUsName = '';
  let avatarUrl = '';
  let avatarImage = '';
  let email = '';
  while (!r.done) {
    const tag = r.readTag();
    if (!tag) break;
    if (tag.field === 1 && tag.wire === WIRE_BYTES) id = r.readString() || fallbackId;
    else if (tag.field === 2 && tag.wire === WIRE_BYTES) name = r.readString();
    else if (tag.field === 5 && tag.wire === WIRE_BYTES) avatarUrl = normalizeAvatarUrl(r.readString());
    else if (tag.field === 14 && tag.wire === WIRE_BYTES) enUsName = r.readString();
    else if (tag.field === 25 && tag.wire === WIRE_BYTES) email = r.readString();
    else if (tag.field === 29 && tag.wire === WIRE_BYTES) avatarImage = decodeImageUrl(r.readBytes());
    else r.skip(tag.wire);
  }
  return { id, name: name || enUsName || id, avatarUrl: avatarUrl || avatarImage, email };
}

export function decodeChattersResponse(payload: Buffer): LarkChatterInfo[] {
  const r = new ProtoReader(payload);
  const out: LarkChatterInfo[] = [];
  while (!r.done) {
    const tag = r.readTag();
    if (!tag) break;
    if (tag.field === 1 && tag.wire === WIRE_BYTES) {
      const entry = new ProtoReader(r.readBytes());
      let key = '';
      let valueBuf: Buffer | undefined;
      while (!entry.done) {
        const et = entry.readTag();
        if (!et) break;
        if (et.field === 1 && et.wire === WIRE_BYTES) key = entry.readString();
        else if (et.field === 2 && et.wire === WIRE_BYTES) valueBuf = entry.readBytes();
        else entry.skip(et.wire);
      }
      if (valueBuf) {
        const chatter = decodeChatterEntity(valueBuf, key);
        if (chatter.id) out.push(chatter);
      }
    } else {
      r.skip(tag.wire);
    }
  }
  return out;
}

export function encodePullFeedCardsRequest(options: { box?: 1 | 2; cursor?: string; count?: number } = {}): Buffer {
  const box = options.box ?? 1;
  const count = Math.max(1, Math.min(100, Math.floor(options.count ?? 100)));
  const cursor = options.cursor?.trim();
  const writer = new ProtoWriter().varint(1, box);
  if (cursor && /^\d+$/.test(cursor) && cursor !== '0') {
    writer.varint(2, 2).varint(3, BigInt(cursor));
  } else {
    writer.varint(2, 1);
  }
  return writer.varint(4, count).finish();
}

export interface DecodedFeedCardsPage {
  cards: LarkFeedCard[];
  inlineChats: LarkChatInfo[];
  nextCursor: string;
}

export function decodeFeedCardsPage(payload: Buffer): DecodedFeedCardsPage {
  const r = new ProtoReader(payload);
  const cards: LarkFeedCard[] = [];
  let nextCursor = '';
  while (!r.done) {
    const tag = r.readTag();
    if (!tag) break;
    if (tag.field === 3 && tag.wire === WIRE_BYTES) {
      const cardReader = new ProtoReader(r.readBytes());
      const card: LarkFeedCard = { id: '', type: 0, updateTime: 0, parentCardId: '' };
      while (!cardReader.done) {
        const ct = cardReader.readTag();
        if (!ct) break;
        if (ct.field === 1 && ct.wire === WIRE_BYTES) card.id = cardReader.readString();
        else if (ct.field === 2 && ct.wire === WIRE_VARINT) card.type = cardReader.readInt32();
        else if (ct.field === 3 && ct.wire === WIRE_VARINT) card.updateTime = Number(cardReader.readSignedInt64String());
        else if (ct.field === 5 && ct.wire === WIRE_VARINT) card.parentCardId = cardReader.readSignedInt64String();
        else cardReader.skip(ct.wire);
      }
      if (card.id) cards.push(card);
    } else if (tag.field === 4 && tag.wire === WIRE_VARINT) {
      nextCursor = r.readSignedInt64String();
    } else {
      r.skip(tag.wire);
    }
  }
  return { cards, inlineChats: decodeChatsResponse(payload), nextCursor };
}

export function decodeFeedCardsResponse(payload: Buffer): LarkFeedCard[] {
  return decodeFeedCardsPage(payload).cards;
}

const TAG = {
  TEXT: 1,
  IMG: 2,
  P: 3,
  AT: 5,
  A: 6,
  EMOTION: 10,
  LINK: 17,
  MEDIA: 18,
  DOCS: 22,
  UL: 26,
  OL: 27,
  LI: 28,
  QUOTE: 29,
  CODE: 30,
  CODE_BLOCK: 31,
  CODE_BLOCK_V2: 37,
} as const;

const BLOCK_TAGS = new Set<number>([
  TAG.P, TAG.DOCS, TAG.UL, TAG.OL, TAG.LI, TAG.QUOTE, TAG.CODE, TAG.CODE_BLOCK, TAG.CODE_BLOCK_V2,
]);

interface DecodedRichElement {
  tag: number;
  property: Buffer;
  childIds: string[];
}

function decodeRichElement(buf: Buffer): DecodedRichElement {
  const r = new ProtoReader(buf);
  let tag = 0;
  let property: Buffer = Buffer.alloc(0);
  const childIds: string[] = [];
  while (!r.done) {
    const t = r.readTag();
    if (!t) break;
    if (t.field === 1 && t.wire === WIRE_VARINT) tag = r.readInt32();
    else if (t.field === 3 && t.wire === WIRE_BYTES) property = r.readBytes();
    else if (t.field === 4 && t.wire === WIRE_BYTES) childIds.push(r.readString());
    else r.skip(t.wire);
  }
  return { tag, property, childIds };
}

function readSingleStringField(buf: Buffer, fieldNumber: number): string {
  const r = new ProtoReader(buf);
  while (!r.done) {
    const t = r.readTag();
    if (!t) break;
    if (t.field === fieldNumber && t.wire === WIRE_BYTES) return r.readString();
    r.skip(t.wire);
  }
  return '';
}

function decodeAnchor(buf: Buffer): { href: string; content: string; textContent: string; isCustom: boolean; scene: number } {
  const r = new ProtoReader(buf);
  let href = '';
  let content = '';
  let textContent = '';
  let isCustom = false;
  let scene = 0;
  while (!r.done) {
    const t = r.readTag();
    if (!t) break;
    if (t.field === 1 && t.wire === WIRE_BYTES) href = r.readString();
    else if (t.field === 2 && t.wire === WIRE_BYTES) content = r.readString();
    else if (t.field === 3 && t.wire === WIRE_BYTES) textContent = r.readString();
    else if (t.field === 9 && t.wire === WIRE_VARINT) isCustom = r.readBool();
    else if (t.field === 10 && t.wire === WIRE_VARINT) scene = r.readInt32();
    else r.skip(t.wire);
  }
  return { href, content, textContent, isCustom, scene };
}

function extractRichText(buf: Buffer | undefined): string {
  if (!buf || !buf.length) return '';
  const r = new ProtoReader(buf);
  const elementIds: string[] = [];
  let innerText = '';
  const dictionary = new Map<string, DecodedRichElement>();

  while (!r.done) {
    const t = r.readTag();
    if (!t) break;
    if (t.field === 1 && t.wire === WIRE_BYTES) {
      elementIds.push(r.readString());
    } else if (t.field === 2 && t.wire === WIRE_BYTES) {
      innerText = r.readString();
    } else if (t.field === 3 && t.wire === WIRE_BYTES) {
      const elementsReader = new ProtoReader(r.readBytes());
      while (!elementsReader.done) {
        const et = elementsReader.readTag();
        if (!et) break;
        if (et.field === 1 && et.wire === WIRE_BYTES) {
          const entry = new ProtoReader(elementsReader.readBytes());
          let key = '';
          let el: DecodedRichElement | undefined;
          while (!entry.done) {
            const mt = entry.readTag();
            if (!mt) break;
            if (mt.field === 1 && mt.wire === WIRE_BYTES) key = entry.readString();
            else if (mt.field === 2 && mt.wire === WIRE_BYTES) el = decodeRichElement(entry.readBytes());
            else entry.skip(mt.wire);
          }
          if (key && el) dictionary.set(key, el);
        } else {
          elementsReader.skip(et.wire);
        }
      }
    } else {
      r.skip(t.wire);
    }
  }

  if (dictionary.size === 0) return innerText.slice(0, MAX_RICH_TEXT_CHARS).trim();

  const seen = new Set<string>();
  let output = '';
  const append = (part: string) => {
    if (!part || output.length >= MAX_RICH_TEXT_CHARS) return;
    output += part.slice(0, MAX_RICH_TEXT_CHARS - output.length);
  };

  const leaf = (tag: number, property: Buffer) => {
    try {
      if (tag === TAG.TEXT || tag === TAG.P) {
        append(readSingleStringField(property, 1));
      } else if (tag === TAG.AT) {
        const display = readSingleStringField(property, 2);
        if (display) append(display.startsWith('@') ? display : `@${display}`);
      } else if (tag === TAG.A || tag === TAG.LINK) {
        const anchor = decodeAnchor(property);
        if (anchor.content && anchor.content !== anchor.href && (anchor.isCustom || anchor.scene)) {
          append(`${anchor.content}(${anchor.href})`);
        } else {
          append(anchor.href || anchor.content || anchor.textContent);
        }
      } else if (tag === TAG.CODE || tag === TAG.CODE_BLOCK || tag === TAG.CODE_BLOCK_V2) {
        append(readSingleStringField(property, 2));
      } else if (tag === TAG.IMG) {
        append('[图片]');
      } else if (tag === TAG.EMOTION) {
        append('[表情]');
      } else if (tag === TAG.MEDIA) {
        append('[视频]');
      }
    } catch {
      /* tolerate unknown leaf */
    }
  };

  const walk = (key: string, ordered: boolean, index: number, depth: number) => {
    if (depth > MAX_RICH_TEXT_DEPTH || output.length >= MAX_RICH_TEXT_CHARS) return;
    const el = dictionary.get(key);
    if (!el || seen.has(key)) return;
    seen.add(key);
    if (el.tag === TAG.LI) append(ordered ? `${index + 1}. ` : '- ');
    if (el.childIds.length) {
      if (BLOCK_TAGS.has(el.tag) && el.tag !== TAG.LI && output && !output.endsWith('\n')) append('\n');
      el.childIds.forEach((child, childIndex) => walk(child, el.tag === TAG.OL, childIndex, depth + 1));
      if (BLOCK_TAGS.has(el.tag) && !output.endsWith('\n')) append('\n');
    } else {
      leaf(el.tag, el.property);
      if (el.tag === TAG.P && !output.endsWith('\n')) append('\n');
    }
  };

  const roots = elementIds.filter(key => dictionary.has(key));
  const traversal = roots.length
    ? roots
    : [...dictionary.keys()].sort((a, b) => Number(a) - Number(b));
  for (const key of traversal) walk(key, false, 0, 0);
  return (output.trim() || innerText.slice(0, MAX_RICH_TEXT_CHARS).trim());
}

export function decodeMessageContent(messageType: number, content: Buffer): string {
  if (!content.length) return '';
  try {
    if (messageType === 4) {
      const r = new ProtoReader(content);
      let text = '';
      let rich: Buffer | undefined;
      while (!r.done) {
        const t = r.readTag();
        if (!t) break;
        if (t.field === 1 && t.wire === WIRE_BYTES) text = r.readString();
        else if (t.field === 3 && t.wire === WIRE_BYTES) rich = r.readBytes();
        else r.skip(t.wire);
      }
      return (extractRichText(rich) || text).trim();
    }
    if (messageType === 2) {
      const r = new ProtoReader(content);
      let title = '';
      let text = '';
      let rich: Buffer | undefined;
      while (!r.done) {
        const t = r.readTag();
        if (!t) break;
        if (t.field === 1 && t.wire === WIRE_BYTES) title = r.readString();
        else if (t.field === 2 && t.wire === WIRE_BYTES) text = r.readString();
        else if (t.field === 6 && t.wire === WIRE_BYTES) rich = r.readBytes();
        else r.skip(t.wire);
      }
      const body = extractRichText(rich) || text;
      return [title, body].filter(Boolean).join('\n').trim();
    }
    if (messageType === 5) return '[图片]';
    if (messageType === 3) return '[文件]';
    if (messageType === 7) return '[语音]';
    if (messageType === 10) return '[表情包]';
    if (messageType === 14) return '[卡片]';
    if (messageType === 11) return '[合并转发]';
    if (messageType === 15) return '[视频]';
    if (messageType === 6) return '[系统消息]';
  } catch {
    return '[消息解析失败]';
  }
  return `[消息类型 ${messageType}]`;
}

function decodeMessageEntity(buf: Buffer, atMe: boolean, fallbackId = ''): LarkIncomingMessage {
  const r = new ProtoReader(buf);
  let id = fallbackId;
  let type = 0;
  let fromId = '';
  let fromType = 1;
  let status = 1;
  let createTime = 0;
  let contentBytes: Buffer = Buffer.alloc(0);
  let rootId = '';
  let parentId = '';
  let chatId = '';
  let channelId = '';
  let cid = '';
  let position = 0;
  let threadId = '';
  let chatType = 0;
  const atUserIds: string[] = [];

  while (!r.done) {
    const t = r.readTag();
    if (!t) break;
    if (t.field === 1 && t.wire === WIRE_BYTES) id = r.readString() || fallbackId;
    else if (t.field === 2 && t.wire === WIRE_VARINT) type = r.readInt32();
    else if (t.field === 3 && t.wire === WIRE_BYTES) fromId = r.readString();
    else if (t.field === 4 && t.wire === WIRE_VARINT) createTime = Number(r.readSignedInt64String());
    else if (t.field === 5 && t.wire === WIRE_BYTES) contentBytes = r.readBytes();
    else if (t.field === 6 && t.wire === WIRE_VARINT) status = r.readInt32();
    else if (t.field === 7 && t.wire === WIRE_VARINT) fromType = r.readInt32();
    else if (t.field === 8 && t.wire === WIRE_BYTES) rootId = r.readString();
    else if (t.field === 9 && t.wire === WIRE_BYTES) parentId = r.readString();
    else if (t.field === 10 && t.wire === WIRE_BYTES) chatId = r.readString();
    else if (t.field === 12 && t.wire === WIRE_BYTES) cid = r.readString();
    else if (t.field === 13 && t.wire === WIRE_VARINT) position = r.readInt32();
    else if (t.field === 20 && t.wire === WIRE_BYTES) threadId = r.readString();
    else if (t.field === 24 && t.wire === WIRE_BYTES) channelId = r.readString();
    else if (t.field === 38 && t.wire === WIRE_BYTES) atUserIds.push(r.readString());
    else if (t.field === 46 && t.wire === WIRE_VARINT) chatType = r.readInt32();
    else if (t.field === 64 && t.wire === WIRE_BYTES) atUserIds.push(...r.readPackedInt64Strings());
    else if (t.field === 64 && t.wire === WIRE_VARINT) atUserIds.push(r.readSignedInt64String());
    else r.skip(t.wire);
  }

  return {
    messageId: id,
    type,
    fromId,
    fromType,
    status,
    chatId: chatId || channelId,
    chatType,
    createTime,
    content: decodeMessageContent(type, contentBytes),
    rootId,
    parentId,
    threadId,
    position,
    cid,
    atUserIds,
    atMe,
  };
}

export function encodePullMessagesByIdsRequest(messageIds: string[]): Buffer {
  const w = new ProtoWriter();
  for (const id of messageIds) w.string(1, id);
  return w.finish();
}

export function decodePullMessagesByIdsResponse(payload: Buffer): LarkIncomingMessage[] {
  const r = new ProtoReader(payload);
  const out: LarkIncomingMessage[] = [];
  while (!r.done) {
    const t = r.readTag();
    if (!t) break;
    if (t.field === 1 && t.wire === WIRE_BYTES) {
      const entry = new ProtoReader(r.readBytes());
      let key = '';
      let valueBuf: Buffer | undefined;
      while (!entry.done) {
        const et = entry.readTag();
        if (!et) break;
        if (et.field === 1 && et.wire === WIRE_BYTES) key = entry.readString();
        else if (et.field === 2 && et.wire === WIRE_BYTES) valueBuf = entry.readBytes();
        else entry.skip(et.wire);
      }
      if (valueBuf) {
        const msg = decodeMessageEntity(valueBuf, false, key);
        if (msg.messageId) out.push(msg);
      }
    } else {
      r.skip(t.wire);
    }
  }
  return out;
}

export function encodePullMessagesByPositionsRequest(chatId: string, positions: number[]): Buffer {
  return new ProtoWriter().string(1, chatId).packedVarints(2, positions).finish();
}

export function decodePullMessagesByPositionsResponse(payload: Buffer): LarkIncomingMessage[] {
  const r = new ProtoReader(payload);
  const out: LarkIncomingMessage[] = [];
  while (!r.done) {
    const t = r.readTag();
    if (!t) break;
    if (t.field === 1 && t.wire === WIRE_BYTES) {
      const entry = new ProtoReader(r.readBytes());
      let valueBuf: Buffer | undefined;
      while (!entry.done) {
        const et = entry.readTag();
        if (!et) break;
        if (et.field === 2 && et.wire === WIRE_BYTES) valueBuf = entry.readBytes();
        else entry.skip(et.wire);
      }
      if (valueBuf) {
        const msg = decodeMessageEntity(valueBuf, false);
        if (msg.messageId) out.push(msg);
      }
    } else {
      r.skip(t.wire);
    }
  }
  return out;
}

export function decodePushMessages(payload: Buffer): LarkIncomingMessage[] {
  if (!payload.length) return [];
  const r = new ProtoReader(payload);
  const rawMessages: Array<{ key: string; bytes: Buffer }> = [];
  const atMeMap = new Map<string, boolean>();

  while (!r.done) {
    const t = r.readTag();
    if (!t) break;
    if (t.field === 1 && t.wire === WIRE_BYTES) {
      const entry = new ProtoReader(r.readBytes());
      let key = '';
      let bytes: Buffer | undefined;
      while (!entry.done) {
        const et = entry.readTag();
        if (!et) break;
        if (et.field === 1 && et.wire === WIRE_BYTES) key = entry.readString();
        else if (et.field === 2 && et.wire === WIRE_BYTES) bytes = entry.readBytes();
        else entry.skip(et.wire);
      }
      if (bytes) rawMessages.push({ key, bytes });
    } else if (t.field === 9 && t.wire === WIRE_BYTES) {
      const entry = new ProtoReader(r.readBytes());
      let key = '';
      let flag = false;
      while (!entry.done) {
        const et = entry.readTag();
        if (!et) break;
        if (et.field === 1 && et.wire === WIRE_BYTES) key = entry.readString();
        else if (et.field === 2 && et.wire === WIRE_VARINT) flag = entry.readBool();
        else entry.skip(et.wire);
      }
      if (key) atMeMap.set(key, flag);
    } else {
      r.skip(t.wire);
    }
  }

  return rawMessages.map(({ key, bytes }) => {
    const decoded = decodeMessageEntity(bytes, Boolean(atMeMap.get(key)), key);
    if (!decoded.atMe && decoded.messageId && atMeMap.get(decoded.messageId)) decoded.atMe = true;
    return decoded;
  });
}

export function decodeBatchCopyMessages(payload: Buffer): { ids: string[]; messages: LarkIncomingMessage[] } {
  const r = new ProtoReader(payload);
  const ids: string[] = [];
  const messages: LarkIncomingMessage[] = [];
  while (!r.done) {
    const t = r.readTag();
    if (!t) break;
    if (t.field === 1 && t.wire === WIRE_BYTES) ids.push(...r.readPackedInt64Strings());
    else if (t.field === 1 && t.wire === WIRE_VARINT) ids.push(r.readSignedInt64String());
    else if (t.field === 3 && t.wire === WIRE_BYTES) {
      const msg = decodeMessageEntity(r.readBytes(), false);
      if (msg.messageId) messages.push(msg);
    } else {
      r.skip(t.wire);
    }
  }
  return { ids, messages };
}

function writeRichText(richText: ProtoWriter, markdown: string): void {
  const rich = markdownToRichText(markdown);
  for (const rootId of rich.elementIds) richText.string(1, rootId);
  richText.string(2, rich.innerText)
    .message(3, elements => {
      for (const node of rich.elements) {
        elements.message(1, entry => {
          entry.string(1, node.id)
            .message(2, el => {
              el.varint(1, node.tag);
              if (node.style) {
                for (const [k, v] of Object.entries(node.style)) {
                  el.message(2, styleEntry => {
                    styleEntry.string(1, k).string(2, v);
                  });
                }
              }
              // Feishu IM gateway requires field 3 (property) to be serialized on every element,
              // even as empty bytes on container nodes (DOCS/P/LI/QUOTE), otherwise HTTP 400.
              el.rawBytes(3, node.property);
              for (const childId of node.childIds ?? []) el.string(4, childId);
            });
        });
      }
      for (const [styleName, styleIds] of rich.styleRefs) {
        elements.message(2, refEntry => {
          refEntry.string(1, styleName)
            .message(2, styleRefMsg => {
              // styleIds is unpacked repeated int32 and may include index 0.
              for (const idx of styleIds) styleRefMsg.rawVarint(1, idx);
            });
        });
      }
      for (const style of rich.styles) {
        elements.message(3, styleMsg => {
          styleMsg.string(1, style.name).string(2, style.value);
        });
      }
    })
    .varint(13, 1); // RichText.version = 1
}

export function encodePutMessageRequest(input: {
  chatId: string;
  text: string;
  cid?: string;
  rootId?: string;
  parentId?: string;
  quote?: boolean;
  threadChat?: boolean;
}): Buffer {
  const w = new ProtoWriter();
  w.varint(1, 2) // Message.Type.POST
    .message(2, content => {
      content.message(14, richText => writeRichText(richText, input.text));
    })
    .string(3, input.chatId);

  const root = input.rootId || input.parentId;
  const parent = input.parentId || input.rootId;
  if (root) w.string(4, root);
  if (parent) w.string(5, parent);

  w.string(6, input.cid || generateRequestCid())
    .bool(7, true)
    .varint(9, 1);
  if (root && !input.quote && !input.threadChat) {
    w.bool(12, true);
  }
  return w.finish();
}

export function decodePutMessageResponse(content: Buffer): string {
  if (!content.length) return '';
  const r = new ProtoReader(content);
  while (!r.done) {
    const t = r.readTag();
    if (!t) break;
    if (t.field === 1 && t.wire === WIRE_BYTES) {
      const msg = decodeMessageEntity(r.readBytes(), false);
      return msg.messageId;
    }
    r.skip(t.wire);
  }
  return '';
}

// Public Web worklet schema for messages.EditMessageRequest and messages.DeleteMessageRequest.
// https://sf1-scmcdn-cn.feishucdn.com/obj/feishu-static/ee/web-client-next/p/static/js/2649.bfd12765.js
export function encodeEditMessageRequest(input: { messageId: string; markdown: string; cid?: string }): Buffer {
  if (!/^[1-9]\d*$/.test(input.messageId)) throw new RangeError('无效的飞书网页消息 ID');
  const id = BigInt(input.messageId);
  if (BigInt.asIntN(64, id) !== id) throw new RangeError('无效的飞书网页消息 ID');
  return new ProtoWriter()
    .varint(1, id)
    .string(2, input.cid || generateRequestCid())
    .varint(3, 2) // Message.Type.POST
    .message(4, content => {
      content.message(1, richText => writeRichText(richText, input.markdown));
    })
    .finish();
}

// Both send and edit return an entities.Message at field 1.
export { decodePutMessageResponse as decodeEditMessageResponse };

export function encodeRecallMessageRequest(messageId: string): Buffer {
  return new ProtoWriter().string(1, messageId).finish();
}

export function decodeRecallMessageResponse(payload: Buffer): string | undefined {
  const r = new ProtoReader(payload);
  while (!r.done) {
    const t = r.readTag();
    if (!t) break;
    if (t.field === 1 && t.wire === WIRE_BYTES) return r.readString();
    r.skip(t.wire);
  }
  return undefined;
}

export function encodePutReactionRequest(messageId: string, reactionType: string): Buffer {
  return new ProtoWriter().string(1, messageId).string(2, reactionType).finish();
}

export function encodeDeleteReactionRequest(messageId: string, reactionType: string): Buffer {
  return new ProtoWriter().string(1, messageId).string(2, reactionType).finish();
}

export function decodePutReactionResponse(payload: Buffer): { count: number } {
  const r = new ProtoReader(payload);
  let count = 0;
  while (!r.done) {
    const t = r.readTag();
    if (!t) break;
    if (t.field === 1 && t.wire === WIRE_VARINT) count = r.readInt32();
    else r.skip(t.wire);
  }
  return { count };
}
