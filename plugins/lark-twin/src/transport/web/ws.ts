import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as http from 'node:http';
import * as https from 'node:https';
import type { Duplex } from 'node:stream';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const WS_OPEN = 1;
export const WS_CLOSING = 2;
export const WS_CLOSED = 3;

const OPCODE_CONT = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_BINARY = 0x2;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
const MAX_FRAGMENTS = 128;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;

function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len < 65536) headerLen = 4;
  else if (len >= 65536) headerLen = 10;

  const frame = Buffer.allocUnsafe(headerLen + 4 + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len < 65536) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
  }
  mask.copy(frame, headerLen);
  for (let i = 0; i < len; i += 1) {
    frame[headerLen + 4 + i] = payload[i]! ^ mask[i & 3]!;
  }
  return frame;
}

class ChunkQueue {
  private chunks: Buffer[] = [];
  private headOffset = 0;
  totalBytes = 0;

  push(chunk: Buffer): void {
    if (!chunk.length) return;
    this.chunks.push(chunk);
    this.totalBytes += chunk.length;
  }

  peekByte(index: number): number {
    let remaining = index + this.headOffset;
    for (const chunk of this.chunks) {
      if (remaining < chunk.length) return chunk[remaining]!;
      remaining -= chunk.length;
    }
    throw new RangeError('ChunkQueue peek out of bounds');
  }

  peekBytes(length: number): Buffer {
    if (length === 0) return Buffer.alloc(0);
    const first = this.chunks[0];
    if (first && first.length - this.headOffset >= length) {
      return first.subarray(this.headOffset, this.headOffset + length);
    }
    const out = Buffer.allocUnsafe(length);
    let copied = 0;
    let skip = this.headOffset;
    for (const chunk of this.chunks) {
      const available = chunk.length - skip;
      const take = Math.min(available, length - copied);
      chunk.copy(out, copied, skip, skip + take);
      copied += take;
      skip = 0;
      if (copied >= length) break;
    }
    return out;
  }

  consume(length: number): Buffer {
    const out = Buffer.from(this.peekBytes(length));
    let remaining = length;
    while (remaining > 0 && this.chunks.length > 0) {
      const first = this.chunks[0]!;
      const available = first.length - this.headOffset;
      if (remaining < available) {
        this.headOffset += remaining;
        remaining = 0;
      } else {
        remaining -= available;
        this.chunks.shift();
        this.headOffset = 0;
      }
    }
    this.totalBytes -= length;
    return out;
  }

  clear(): void {
    this.chunks = [];
    this.headOffset = 0;
    this.totalBytes = 0;
  }
}

/**
 * Zero-dependency RFC 6455 WebSocket client with bounded memory, protocol validation,
 * custom handshake headers, and AbortSignal cancellation.
 */
export class SimpleWebSocket extends EventEmitter {
  readyState = 0;
  private socket?: Duplex;
  private req?: http.ClientRequest;
  private readonly queue = new ChunkQueue();
  private fragments: Buffer[] = [];
  private fragmentBytes = 0;
  private fragmentOpcode = 0;
  private closed = false;

  constructor(
    urlString: string,
    options: { headers?: Record<string, string>; handshakeTimeout?: number; signal?: AbortSignal } = {},
  ) {
    super();
    const url = new URL(urlString);
    const secure = url.protocol === 'wss:' || url.protocol === 'https:';
    const key = randomBytes(16).toString('base64');
    const expectedAccept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');

    const req = (secure ? https : http).request({
      hostname: url.hostname,
      port: url.port ? Number(url.port) : (secure ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: {
        ...options.headers,
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': key,
      },
    });
    this.req = req;

    const timeoutMs = options.handshakeTimeout ?? 15_000;
    const timer = setTimeout(() => {
      req.destroy(new Error(`WebSocket handshake timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      clearTimeout(timer);
      req.destroy(new Error('WebSocket handshake aborted'));
      this.terminate();
    };
    if (options.signal?.aborted) {
      queueMicrotask(onAbort);
      return;
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const cleanupHandshake = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      this.req = undefined;
    };

    req.on('upgrade', (res, socket, head) => {
      cleanupHandshake();
      if (this.closed) {
        socket.destroy();
        return;
      }
      const accept = res.headers['sec-websocket-accept'];
      if (accept !== expectedAccept) {
        socket.destroy();
        this.fail(new Error('Invalid Sec-WebSocket-Accept header'));
        return;
      }
      this.socket = socket;
      this.readyState = WS_OPEN;
      socket.on('data', (chunk: Buffer) => this.onData(chunk));
      socket.on('error', (error: Error) => this.fail(error));
      socket.on('close', () => this.finishClose());
      this.emit('open');
      if (head && head.length > 0) this.onData(head);
    });

    req.on('response', res => {
      cleanupHandshake();
      res.resume();
      this.fail(new Error(`Unexpected WebSocket server response: HTTP ${res.statusCode ?? 0}`));
    });

    req.on('error', error => {
      cleanupHandshake();
      this.fail(error);
    });

    req.end();
  }

  send(data: Uint8Array | string): void {
    if (this.readyState !== WS_OPEN || !this.socket) return;
    const isString = typeof data === 'string';
    const payload = isString ? Buffer.from(data, 'utf8') : Buffer.from(data);
    this.socket.write(encodeClientFrame(isString ? OPCODE_TEXT : OPCODE_BINARY, payload));
  }

  close(code = 1000): void {
    if (this.closed) return;
    if (this.readyState === WS_OPEN && this.socket) {
      this.readyState = WS_CLOSING;
      const body = Buffer.alloc(2);
      body.writeUInt16BE(code, 0);
      try { this.socket.write(encodeClientFrame(OPCODE_CLOSE, body)); } catch { /* ignore */ }
      try { this.socket.end(); } catch { /* ignore */ }
    } else {
      this.terminate();
    }
  }

  terminate(): void {
    try { this.req?.destroy(); } catch { /* ignore */ }
    this.req = undefined;
    try { this.socket?.destroy(); } catch { /* ignore */ }
    this.finishClose();
  }

  private fail(error: Error, closeCode?: number): void {
    if (this.closed) return;
    if (closeCode && this.readyState === WS_OPEN && this.socket) {
      const body = Buffer.alloc(2);
      body.writeUInt16BE(closeCode, 0);
      try { this.socket.write(encodeClientFrame(OPCODE_CLOSE, body)); } catch { /* ignore */ }
    }
    try { this.req?.destroy(); } catch { /* ignore */ }
    try { this.socket?.destroy(); } catch { /* ignore */ }
    this.emit('error', error);
    this.finishClose();
  }

  private finishClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = WS_CLOSED;
    this.req = undefined;
    this.socket = undefined;
    this.queue.clear();
    this.fragments = [];
    this.fragmentBytes = 0;
    this.fragmentOpcode = 0;
    this.emit('close');
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return;
    this.queue.push(chunk);
    if (this.queue.totalBytes > MAX_BUFFER_BYTES) {
      this.fail(new Error('WebSocket receive buffer exceeded limit'), 1009);
      return;
    }

    while (!this.closed && this.queue.totalBytes >= 2) {
      const b0 = this.queue.peekByte(0);
      const b1 = this.queue.peekByte(1);
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;

      if (rsv !== 0) {
        this.fail(new Error('WebSocket protocol error: non-zero RSV bits'), 1002);
        return;
      }
      if (masked) {
        this.fail(new Error('WebSocket protocol error: masked server frame'), 1002);
        return;
      }
      const isControl = opcode >= 0x8;
      if (
        opcode !== OPCODE_CONT && opcode !== OPCODE_TEXT && opcode !== OPCODE_BINARY
        && opcode !== OPCODE_CLOSE && opcode !== OPCODE_PING && opcode !== OPCODE_PONG
      ) {
        this.fail(new Error(`WebSocket protocol error: reserved opcode ${opcode}`), 1002);
        return;
      }
      if (isControl && !fin) {
        this.fail(new Error('WebSocket protocol error: fragmented control frame'), 1002);
        return;
      }

      let length = b1 & 0x7f;
      let headerSize = 2;
      if (length === 126) {
        if (this.queue.totalBytes < 4) return;
        const hdr = this.queue.peekBytes(4);
        length = hdr.readUInt16BE(2);
        headerSize = 4;
      } else if (length === 127) {
        if (this.queue.totalBytes < 10) return;
        const hdr = this.queue.peekBytes(10);
        const bigLen = hdr.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_FRAME_BYTES)) {
          this.fail(new Error('WebSocket frame exceeds maximum allowed size'), 1009);
          return;
        }
        length = Number(bigLen);
        headerSize = 10;
      }

      if (isControl && length > 125) {
        this.fail(new Error('WebSocket protocol error: control frame payload > 125'), 1002);
        return;
      }
      if (length > MAX_FRAME_BYTES) {
        this.fail(new Error('WebSocket frame exceeds maximum allowed size'), 1009);
        return;
      }
      if (this.queue.totalBytes < headerSize + length) return;

      this.queue.consume(headerSize);
      const payload = this.queue.consume(length);

      if (opcode === OPCODE_PING) {
        if (this.readyState === WS_OPEN && this.socket) {
          try { this.socket.write(encodeClientFrame(OPCODE_PONG, payload)); } catch { /* ignore */ }
        }
        this.emit('ping', payload);
        continue;
      }
      if (opcode === OPCODE_PONG) {
        this.emit('pong', payload);
        continue;
      }
      if (opcode === OPCODE_CLOSE) {
        this.close();
        this.finishClose();
        return;
      }

      if (opcode === OPCODE_TEXT || opcode === OPCODE_BINARY) {
        if (this.fragmentOpcode !== 0) {
          this.fail(new Error('WebSocket protocol error: new data frame while fragmented message pending'), 1002);
          return;
        }
        if (fin) {
          this.emit('message', payload);
        } else {
          this.fragmentOpcode = opcode;
          this.fragments = [payload];
          this.fragmentBytes = payload.length;
        }
      } else if (opcode === OPCODE_CONT) {
        if (this.fragmentOpcode === 0) {
          this.fail(new Error('WebSocket protocol error: unexpected continuation frame'), 1002);
          return;
        }
        this.fragments.push(payload);
        this.fragmentBytes += payload.length;
        if (this.fragments.length > MAX_FRAGMENTS || this.fragmentBytes > MAX_MESSAGE_BYTES) {
          this.fail(new Error('WebSocket fragmented message exceeded limits'), 1009);
          return;
        }
        if (fin) {
          const full = Buffer.concat(this.fragments, this.fragmentBytes);
          this.fragments = [];
          this.fragmentBytes = 0;
          this.fragmentOpcode = 0;
          this.emit('message', full);
        }
      }
    }
  }
}
