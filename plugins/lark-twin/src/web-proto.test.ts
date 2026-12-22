import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { isChatAllowed, isSelfEmittedMessage, matchesChatList, resolveDeliveryDecision } from './guard.js';
import { parseSelfTrigger } from './trigger.js';
import { LarkWebTransport } from './transport/lark-web.js';
import { CookieJar, fetchWithRegionJar, LarkAuthError, validateCredentials } from './transport/web/auth.js';
import { markdownToRichText, RICH_TAG } from './transport/web/markdown.js';
import {
  decodeChatsResponse,
  decodeEditMessageResponse,
  decodeFeedCardsPage,
  decodeFrame,
  decodePacket,
  decodePushMessages,
  decodePutMessageResponse,
  decodePutReactionResponse,
  decodeRecallMessageResponse,
  encodeAckPacket,
  encodeDeleteReactionRequest,
  encodeEditMessageRequest,
  encodeFrame,
  encodePacket,
  encodePullFeedCardsRequest,
  encodePutMessageRequest,
  encodePutReactionRequest,
  encodeRecallMessageRequest,
  generateRequestCid,
} from './transport/web/proto.js';
import { LarkProtocolClient } from './transport/web/client.js';
import { getRegion } from './transport/web/region.js';
import { TransportError } from './transport/types.js';
import { ProtoReader, ProtoWriter, WIRE_BYTES, WIRE_VARINT } from './transport/web/wire.js';
import { resolveTwinSettings } from './types.js';

describe('web protobuf wire & protocol codecs', () => {
  it('encodes and decodes gzip-compressed WebSocket frames carrying PushMessagesRequest with cid', () => {
    const textProp = new ProtoWriter().string(1, '/ai 帮我总结一下').finish();
    const richText = new ProtoWriter()
      .string(1, 'e1')
      .string(2, '/ai 帮我总结一下')
      .message(3, elements => {
        elements.message(1, entry => {
          entry.string(1, 'e1').message(2, el => {
            el.varint(1, 1).bytes(3, textProp);
          });
        });
      })
      .finish();
    const textContent = new ProtoWriter().string(1, 'fallback').bytes(3, richText).finish();
    const msgBytes = new ProtoWriter()
      .string(1, '7654321098765432100')
      .varint(2, 4)
      .string(3, '7001122334455')
      .varint(4, 1796100000)
      .bytes(5, textContent)
      .varint(6, 1)
      .varint(7, 1)
      .string(8, '7654321098765432000')
      .string(9, '7654321098765432050')
      .string(10, '7123456789012')
      .string(12, 'cid-abc123')
      .varint(13, 42)
      .varint(46, 2)
      .finish();

    const pushPayload = new ProtoWriter()
      .message(1, entry => {
        entry.string(1, '7654321098765432100').bytes(2, msgBytes);
      })
      .message(9, entry => {
        entry.string(1, '7654321098765432100').bool(2, true);
      })
      .finish();

    const packetBytes = encodePacket({ sid: 'sid-123', payloadType: 1, cmd: 6, payload: pushPayload });
    const frameBytes = new ProtoWriter()
      .varint(1, 100)
      .varint(2, 200)
      .varint(3, 1)
      .varint(4, 1)
      .string(6, 'gzip')
      .string(7, 'pb')
      .bytes(8, gzipSync(packetBytes))
      .finish();

    const decoded = decodeFrame(frameBytes);
    const messages = decodePushMessages(decoded.packet!.payload!);
    assert.equal(messages.length, 1);
    assert.equal(messages[0]!.cid, 'cid-abc123');
    assert.equal(messages[0]!.rootId, '7654321098765432000');
    assert.equal(messages[0]!.parentId, '7654321098765432050');
    assert.equal(messages[0]!.atMe, true);
    assert.equal(messages[0]!.content, '/ai 帮我总结一下');
  });

  it('matches self-authored Web mentions using packed numeric IDs and the rendered mention', async ({ mock }) => {
    const selfId = '7001122334455';
    const chatId = '7123456789012';
    const messageId = '7654321098765432100';
    const richText = new ProtoWriter().string(1, 'at').string(1, 'command').message(3, elements => {
      elements.message(1, entry => {
        entry.string(1, 'at').message(2, element => {
          element.varint(1, 5).message(3, property => property.string(1, selfId).string(2, '示例用户'));
        });
      });
      elements.message(1, entry => {
        entry.string(1, 'command').message(2, element => {
          element.varint(1, 1).message(3, property => property.string(1, ' /ai /停'));
        });
      });
    });
    const payload = new ProtoWriter().message(1, item => {
      item.varint(1, 1).message(2, entity => {
        entity.string(1, messageId).varint(2, 4).string(3, selfId).string(10, chatId).varint(13, 1)
          .packedVarints(64, [BigInt(selfId)])
          .message(5, content => content.bytes(3, richText.finish()));
      });
    }).finish();
    const gateway: typeof fetch = async (_url, options) => {
      const cmd = new Headers(options?.headers).get('x-command');
      assert.ok(cmd === '43' || cmd === '64');
      return new Response(new Uint8Array(encodePacket(cmd === '43' ? { payload } : { payloadType: 1 })));
    };
    mock.method(globalThis, 'fetch', gateway);
    const transport = new LarkWebTransport({
      region: 'feishu', cookies: {}, savedAt: 0, deviceId: '', appKey: '', userId: selfId,
      csrfToken: '', webAppId: '', account: { userId: selfId, name: '示例用户' },
    });
    const [message] = await transport.listRecentMessages({ chatId, name: '示例群', chatType: 'group' }, 1, { beforePosition: 1 });
    assert.ok(message);
    assert.equal(message.sender.id, selfId);
    assert.equal(message.atMe, true);
    assert.deepEqual(message.atUserIds, [selfId]);
    assert.deepEqual(parseSelfTrigger(message, ['/ai'], selfId, true), { prefix: '/ai', prompt: '/stop' });
  });

  it('derives a stable Web CID for each purpose while preserving the gateway format', () => {
    const preview = generateRequestCid('synthetic-turn:preview');
    assert.match(preview, /^[a-z0-9]{10}$/i);
    assert.equal(generateRequestCid('synthetic-turn:preview'), preview);
    assert.notEqual(generateRequestCid('synthetic-turn:final'), preview);
    assert.match(generateRequestCid(), /^[a-z0-9]{10}$/i);
  });

  it('preserves distinct rootId, parentId, and stable cid in PutMessageRequest', () => {
    const reqBytes = encodePutMessageRequest({
      chatId: '7123456789012',
      text: '已收到，马上处理',
      cid: 'stable-cid-9',
      rootId: '7654321098765432000',
      parentId: '7654321098765432050',
      quote: false,
      threadChat: false,
    });
    const r = new ProtoReader(reqBytes);
    let rootId = '';
    let parentId = '';
    let cid = '';
    let isReplyInThread = false;
    while (!r.done) {
      const t = r.readTag()!;
      if (t.field === 4 && t.wire === WIRE_BYTES) rootId = r.readString();
      else if (t.field === 5 && t.wire === WIRE_BYTES) parentId = r.readString();
      else if (t.field === 6 && t.wire === WIRE_BYTES) cid = r.readString();
      else if (t.field === 12 && t.wire === WIRE_VARINT) isReplyInThread = r.readBool();
      else r.skip(t.wire);
    }
    assert.equal(rootId, '7654321098765432000');
    assert.equal(parentId, '7654321098765432050');
    assert.equal(cid, 'stable-cid-9');
    assert.equal(isReplyInThread, true);

    const respBytes = new ProtoWriter().message(1, msg => { msg.string(1, '7654321098765432999'); }).finish();
    assert.equal(decodePutMessageResponse(respBytes), '7654321098765432999');
  });

  it('encodes Web edit and recall with their different ID wire types and decodes receipts', () => {
    const messageId = '7654321098765432001';
    const edit = new ProtoReader(encodeEditMessageRequest({
      messageId, markdown: '**updated**', cid: 'edit-cid',
    }));
    assert.deepEqual(edit.readTag(), { field: 1, wire: WIRE_VARINT });
    assert.equal(edit.readSignedInt64String(), messageId);
    assert.deepEqual(edit.readTag(), { field: 2, wire: WIRE_BYTES });
    assert.equal(edit.readString(), 'edit-cid');
    assert.deepEqual(edit.readTag(), { field: 3, wire: WIRE_VARINT });
    assert.equal(edit.readInt32(), 2);
    assert.deepEqual(edit.readTag(), { field: 4, wire: WIRE_BYTES });
    const content = new ProtoReader(edit.readBytes());
    assert.deepEqual(content.readTag(), { field: 1, wire: WIRE_BYTES });
    const richText = new ProtoReader(content.readBytes());
    assert.deepEqual(richText.readTag(), { field: 1, wire: WIRE_BYTES });
    assert.ok(richText.readString());
    assert.deepEqual(richText.readTag(), { field: 2, wire: WIRE_BYTES });
    assert.equal(richText.readString(), 'updated');
    assert.ok(content.done && edit.done);

    const editReceipt = new ProtoWriter().message(1, message => message.string(1, messageId)).finish();
    assert.equal(decodeEditMessageResponse(editReceipt), messageId);
    const recall = new ProtoReader(encodeRecallMessageRequest(messageId));
    assert.deepEqual(recall.readTag(), { field: 1, wire: WIRE_BYTES });
    assert.equal(recall.readString(), messageId);
    assert.ok(recall.done);
    assert.equal(decodeRecallMessageResponse(Buffer.from([0x0a, 0x00])), '');
    assert.equal(decodeRecallMessageResponse(Buffer.alloc(0)), undefined);
  });

  it('routes sends, edits and recalls through the matching Gateway RPC and checks receipts', async ({ mock }) => {
    const chatId = '7123456789012';
    const messageId = '7654321098765432001';
    const commands: number[] = [];
    let emptyRecall = false;
    const gateway: typeof fetch = async (url, options) => {
      assert.equal(String(url), getRegion('feishu').gatewayUrl);
      assert.equal(options?.method, 'POST');
      const cmd = Number(new Headers(options?.headers).get('x-command'));
      const packet = decodePacket(options?.body as Uint8Array);
      assert.equal(packet.cmd, cmd);
      commands.push(cmd);
      if (cmd === 5) return new Response(null, { status: 503 });
      if (cmd === 9 && emptyRecall) {
        return new Response(new Uint8Array(encodePacket({ payloadType: 1 })));
      }
      const payload = cmd === 9
        ? new ProtoWriter().string(1, messageId).finish()
        : new ProtoWriter().message(1, msg => msg.string(1, messageId)).finish();
      return new Response(new Uint8Array(encodePacket({ payload })));
    };
    mock.method(globalThis, 'fetch', gateway);
    const transport = new LarkWebTransport({
      region: 'feishu', cookies: {}, savedAt: 0, deviceId: '', appKey: '', userId: '123',
      csrfToken: '', webAppId: '', account: { userId: '123', name: 'Synthetic user' },
    });

    await transport.editMessage({ chatId, messageId, markdown: 'updated' });
    await transport.recallMessage({ chatId, messageId });
    emptyRecall = true;
    await assert.rejects(() => transport.recallMessage({ chatId, messageId }), /未确认消息撤回/);
    await assert.rejects(
      () => transport.replyAsUser({ chatId, markdown: 'reply', inThread: false }),
      (error: unknown) => error instanceof TransportError && error.options.uncertain === true,
    );
    assert.deepEqual(commands, [900010, 9, 9, 5]);
  });

  it('roundtrips max protobuf field number without 32-bit overflow and uses map key fallback', () => {
    const maxField = 0x1fffffff;
    const encoded = new ProtoWriter().string(maxField, 'ok').finish();
    const r = new ProtoReader(encoded);
    const tag = r.readTag()!;
    assert.equal(tag.field, maxField);
    assert.equal(r.readString(), 'ok');

    const chatsPayload = new ProtoWriter()
      .message(1, entry => {
        entry.string(1, '7123456789012').message(2, chat => {
          chat.varint(2, 2).string(4, 'Codex 测试群').string(134, 'oc_6e52aaf02640315ac2264acdca49d2b0');
        });
      })
      .finish();
    const chats = decodeChatsResponse(chatsPayload);
    assert.equal(chats.length, 1);
    assert.equal(chats[0]!.id, '7123456789012');
    assert.equal(matchesChatList({ chatId: chats[0]!.id, openChatId: chats[0]!.openChatId, name: chats[0]!.name }, ['oc_6e52aaf02640315ac2264acdca49d2b0']), true);

    assert.equal(decodeFrame(encodeAckPacket('sid-999')).packet?.sid, 'sid-999');
    assert.ok(encodePutReactionRequest('123', 'DONE').length > 0);
    assert.equal(decodePutReactionResponse(new ProtoWriter().varint(1, 1).finish()).count, 1);
    assert.equal(decodePacket(encodePacket({ status: 400, sid: 'err' })).status, 400);
    assert.equal(decodeFrame(encodeFrame({ sid: 's1', cmd: 4, payloadType: 1 })).packet?.cmd, 4);
  });
});

describe('security and policy regressions from review', () => {
  it('blocks off-domain and HTTP downgrade redirects without leaking cookies', async () => {
    const region = getRegion('feishu');
    const jar = new CookieJar({ session: 'secret-sess' }, 'feishu.cn');
    assert.equal(jar.headerFor('https://open-dev.feishu.cn/messenger/'), 'session=secret-sess');
    assert.equal(jar.headerFor('http://open-dev.feishu.cn/messenger/'), '');
    assert.equal(jar.headerFor('https://evil.example.com/steal'), '');

    let evilCalled = false;
    const crossSiteFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('evil.example.com')) {
        evilCalled = true;
        return new Response('stolen', { status: 200 });
      }
      return new Response(null, { status: 302, headers: { location: 'https://evil.example.com/steal?token=1' } });
    };
    await assert.rejects(
      () => fetchWithRegionJar(crossSiteFetch, 'https://accounts.feishu.cn/login', {}, jar, region),
      (err: unknown) => err instanceof LarkAuthError && err.code === 'LARK_UNTRUSTED_REDIRECT' && !err.message.includes('token=1'),
    );
    assert.equal(evilCalled, false);

    const httpDowngradeFetch: typeof fetch = async () =>
      new Response(null, { status: 302, headers: { location: 'http://open-dev.feishu.cn/messenger/' } });
    await assert.rejects(
      () => fetchWithRegionJar(httpDowngradeFetch, 'https://accounts.feishu.cn/login', {}, jar, region),
      (err: unknown) => err instanceof LarkAuthError && err.code === 'LARK_UNTRUSTED_REDIRECT',
    );
  });

  it('enforces top-N recentChatIds in recent mode, explicit draft override over wildcard, and CID self-echo guard', () => {
    const settings = {
      ...resolveTwinSettings({ listenScope: 'recent', recentChatLimit: '1', defaultDelivery: 'draft' }),
      autoSendChats: ['*'],
      draftOverrideChats: ['oc_group_1'],
    };
    const recentIds = new Set(['oc_group_1']);
    assert.equal(isChatAllowed({ chatId: 'oc_group_1', name: 'A', chatType: 'group' }, settings, recentIds), true);
    assert.equal(isChatAllowed({ chatId: 'oc_group_2', name: 'B', chatType: 'group' }, settings, recentIds), false);

    assert.equal(
      resolveDeliveryDecision({ chat: { chatId: 'oc_group_1', name: 'A', chatType: 'group' }, settings, answer: 'hi' }).mode,
      'draft',
    );
    assert.equal(
      resolveDeliveryDecision({ chat: { chatId: 'oc_group_2', name: 'B', chatType: 'group' }, settings, answer: 'hi' }).mode,
      'auto',
    );

    // Push arrives before HTTP receipt (sentIds empty, no signature), CID excludes self-echo.
    assert.equal(
      isSelfEmittedMessage(
        { messageId: 'om_new', text: '/ai reply without sig', cid: 'cid-outbound-1' },
        new Set(),
        '',
        new Set(['cid-outbound-1']),
      ),
      true,
    );

    // Bridges legacy oc_... whitelist rule to Web numeric chat when openChatId is omitted by gateway.
    const names = new Map([['oc_6e52aaf02640315ac2264acdca49d2b0', 'Codex 测试群']]);
    const resolveName = (rule: string) => names.get(rule);
    assert.equal(
      matchesChatList({ chatId: '7703888466982996984', name: 'Codex 测试群' }, ['oc_6e52aaf02640315ac2264acdca49d2b0'], resolveName),
      true,
    );
    assert.equal(
      matchesChatList({ chatId: '9999999999999999999', name: 'Codex 测试群 2' }, ['oc_6e52aaf02640315ac2264acdca49d2b0'], resolveName),
      false,
    );
  });

  it('converts Markdown into Feishu POST RichText with DOCS root, required property bytes, styles/styleRefs, and quote vs thread flags', () => {
    const built = markdownToRichText('## 推荐项目\n\n- **APM**：看 [GitHub](https://github.com/microsoft/apm) 和 `pnpm test`\n\n```ts\nconst x = 1;\n```');
    assert.equal(built.elementIds.length, 1);
    const rootNode = built.elements.find(el => el.id === built.elementIds[0]);
    assert.equal(rootNode?.tag, RICH_TAG.DOCS);
    assert.ok(built.elements.some(el => el.tag === RICH_TAG.UL));
    assert.ok(built.elements.some(el => el.tag === RICH_TAG.LI));
    assert.ok(built.elements.some(el => el.tag === RICH_TAG.A));
    assert.ok(built.elements.some(el => el.tag === RICH_TAG.CODE_BLOCK));
    assert.ok(built.elements.some(el => el.tag === RICH_TAG.TEXT && el.style?.fontWeight === 'bold'));
    assert.ok(built.styles.some(s => s.name === 'fontWeight' && s.value === 'bold'));
    assert.ok((built.styleRefs.get('fontWeight') ?? []).includes(0));
    assert.equal(built.innerText.includes('**'), false);
    assert.equal(built.innerText.includes('pnpm test'), true);

    // Every element serialized in PutMessageRequest MUST contain field 3 (property bytes) so Feishu proto2 unmarshal succeeds.
    const quoteBytes = encodePutMessageRequest({
      chatId: '7123456789012',
      text: '## 推荐\n\n- **DeepSeek**：[GitHub](https://github.com/deepseek-ai/dsh-superagent-prototype)',
      rootId: '7714223842529168376',
      parentId: '7714223842529168376',
      quote: true,
      threadChat: false,
    });
    const r = new ProtoReader(quoteBytes);
    let msgType = 0;
    let isReplyInThread = false;
    let contentBuf: Buffer | undefined;
    while (!r.done) {
      const t = r.readTag()!;
      if (t.field === 1 && t.wire === WIRE_VARINT) msgType = r.readInt32();
      else if (t.field === 2 && t.wire === WIRE_BYTES) contentBuf = r.readBytes();
      else if (t.field === 12 && t.wire === WIRE_VARINT) isReplyInThread = r.readBool();
      else r.skip(t.wire);
    }
    assert.equal(msgType, 2); // Message.Type.POST
    assert.equal(isReplyInThread, false);
    assert.ok(contentBuf && contentBuf.length > 0);

    // Verify every RichTextElement in dictionary has field 3 serialized and styleRefs includes 0-based index
    const cr = new ProtoReader(contentBuf!);
    let richBuf: Buffer | undefined;
    while (!cr.done) {
      const t = cr.readTag()!;
      if (t.field === 14 && t.wire === WIRE_BYTES) richBuf = cr.readBytes();
      else cr.skip(t.wire);
    }
    assert.ok(richBuf);
    const rr = new ProtoReader(richBuf!);
    let elementsBuf: Buffer | undefined;
    let richVersion = 0;
    while (!rr.done) {
      const t = rr.readTag()!;
      if (t.field === 3 && t.wire === WIRE_BYTES) elementsBuf = rr.readBytes();
      else if (t.field === 13 && t.wire === WIRE_VARINT) richVersion = rr.readInt32();
      else rr.skip(t.wire);
    }
    assert.equal(richVersion, 1);
    assert.ok(elementsBuf);
    const er = new ProtoReader(elementsBuf!);
    let elementCount = 0;
    let styleRefCount = 0;
    let styleCount = 0;
    while (!er.done) {
      const t = er.readTag()!;
      if (t.field === 1 && t.wire === WIRE_BYTES) {
        const entry = new ProtoReader(er.readBytes());
        let elBuf: Buffer | undefined;
        while (!entry.done) {
          const et = entry.readTag()!;
          if (et.field === 2 && et.wire === WIRE_BYTES) elBuf = entry.readBytes();
          else entry.skip(et.wire);
        }
        assert.ok(elBuf);
        const elr = new ProtoReader(elBuf!);
        let hasPropertyField = false;
        while (!elr.done) {
          const lt = elr.readTag()!;
          if (lt.field === 3 && lt.wire === WIRE_BYTES) {
            hasPropertyField = true;
            elr.readBytes();
          } else {
            elr.skip(lt.wire);
          }
        }
        assert.equal(hasPropertyField, true);
        elementCount += 1;
      } else if (t.field === 2 && t.wire === WIRE_BYTES) {
        styleRefCount += 1;
        er.readBytes();
      } else if (t.field === 3 && t.wire === WIRE_BYTES) {
        styleCount += 1;
        er.readBytes();
      } else {
        er.skip(t.wire);
      }
    }
    assert.ok(elementCount >= 5);
    assert.ok(styleRefCount >= 1);
    assert.ok(styleCount >= 1);
    assert.ok(encodeDeleteReactionRequest('123', 'Typing').length > 0);
  });

  it('follows enterprise larkoffice.com dual-domain messenger redirects without overwriting primary feishu.cn cookies', async () => {
    const fetcher: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('frontier_ticket')) {
        return Response.json({ ticket: 'tkt-1' });
      }
      if (url.includes('/accounts/web/user')) {
        return Response.json({ data: { user: { id: '7123456', name: '示例用户' } } });
      }
      if (url === 'https://open-dev.feishu.cn/messenger/') {
        return new Response(null, { status: 302, headers: { location: 'https://example.larkoffice.com/messenger/' } });
      }
      if (url === 'https://example.larkoffice.com/messenger/') {
        return new Response('<script>window.cfg={appKey:"app-enterprise",teaAppId:161471};</script>', {
          status: 200,
          headers: { 'set-cookie': 'session=larkoffice-only; Domain=example.larkoffice.com; Path=/; Secure' },
        });
      }
      if (url.includes('/accounts/csrf')) {
        return Response.json({ ok: true });
      }
      throw new Error(`unexpected fetch url: ${url}`);
    };

    const creds = await validateCredentials({
      region: 'feishu',
      cookies: { session: 'feishu-primary', passport_web_did: 'did-1', swp_csrf_token: 'csrf-1' },
      fetcher,
    });
    assert.equal(creds.appKey, 'app-enterprise');
    assert.equal(creds.cookies.session, 'feishu-primary');
    assert.equal(creds.cookieEntries?.session?.domain, 'feishu.cn');
  });

  it('keeps primary domain cookies intact when a subdomain clears or sets a host-scoped cookie, and falls back to defaultAppKey on tenant SSO redirect loops', async () => {
    const jar = new CookieJar({ session: 'primary-sess' }, 'feishu.cn');
    jar.absorb(
      new Headers({ 'set-cookie': 'session=; Path=/; Max-Age=0; Secure' }),
      'https://example.feishu.cn/accounts/page/login',
    );
    assert.equal(jar.get('session'), 'primary-sess');
    assert.equal(jar.headerFor('https://login.feishu.cn/suite/passport/frontier_ticket/'), 'session=primary-sess');

    jar.absorb(
      new Headers({ 'set-cookie': 'session=tenant-only; Path=/; Secure' }),
      'https://example.feishu.cn/messenger/',
    );
    assert.equal(jar.headerFor('https://login.feishu.cn/accounts/page/login'), 'session=primary-sess');
    assert.equal(jar.headerFor('https://example.feishu.cn/messenger/'), 'session=tenant-only; session=primary-sess');

    const fetcher: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('frontier_ticket')) return Response.json({ ticket: 'tkt-enterprise' });
      if (url.includes('/accounts/web/user')) {
        return Response.json({ data: { user: { id: '7123456', name: '示例用户', tenant: { tenant_full_domain: 'example.feishu.cn' } } } });
      }
      if (url.includes('/accounts/csrf')) return Response.json({ ok: true });
      if (url.includes('/messenger') || url.includes('/accounts/page/login')) {
        return new Response(null, { status: 302, headers: { location: 'https://example.feishu.cn/accounts/page/login' } });
      }
      throw new Error(`unexpected fetch url: ${url}`);
    };

    const creds = await validateCredentials({
      region: 'feishu',
      cookies: { session: 'primary-sess', passport_web_did: 'did-1', swp_csrf_token: 'csrf-1' },
      fetcher,
    });
    assert.equal(creds.appKey, '5f45da0e6c7a17dcba80494ef0ab9b21');
    assert.equal(creds.cookies.session, 'primary-sess');
  });

  it('paginates CMD_PULL_FEED across inbox and done boxes using inline chat entities and stops early on exact match', async () => {
    const buildFeedPage = (items: Array<{ id: string; name: string; updateTime: number }>, nextCursor?: number): Buffer => {
      const w = new ProtoWriter();
      for (const item of items) {
        w.message(1, entry => {
          entry.string(1, item.id).message(2, chat => {
            chat.string(1, item.id).varint(2, 2).string(4, item.name).varint(12, 10);
          });
        });
        w.message(3, card => {
          card.string(1, item.id).varint(2, 1).varint(3, item.updateTime);
        });
      }
      if (nextCursor !== undefined) w.varint(4, nextCursor);
      return w.finish();
    };

    const req1 = encodePullFeedCardsRequest({ box: 1, count: 100 });
    const req2 = encodePullFeedCardsRequest({ box: 1, cursor: '1700000100', count: 100 });
    assert.notDeepEqual(req1, req2);

    const decoded = decodeFeedCardsPage(buildFeedPage([{ id: '101', name: '第一页群', updateTime: 1700000200 }], 1700000100));
    assert.equal(decoded.nextCursor, '1700000100');
    assert.equal(decoded.inlineChats[0]?.name, '第一页群');

    const seenRequests: Array<{ box: number; getType: number; cursor: string }> = [];
    const fetcher: typeof fetch = async (_input, init) => {
      const packet = decodePacket(Buffer.from(init?.body as Uint8Array));
      assert.equal(packet.cmd, 1000);
      const r = new ProtoReader(packet.payload ?? Buffer.alloc(0));
      let box = 0;
      let getType = 0;
      let cursor = '';
      while (!r.done) {
        const tag = r.readTag();
        if (!tag) break;
        if (tag.field === 1 && tag.wire === WIRE_VARINT) box = r.readInt32();
        else if (tag.field === 2 && tag.wire === WIRE_VARINT) getType = r.readInt32();
        else if (tag.field === 3 && tag.wire === WIRE_VARINT) cursor = r.readSignedInt64String();
        else r.skip(tag.wire);
      }
      seenRequests.push({ box, getType, cursor });
      let responsePayload: Buffer;
      if (box === 1 && getType === 1) {
        responsePayload = buildFeedPage([{ id: '101', name: '活跃群 A', updateTime: 1700000200 }], 1700000100);
      } else if (box === 1 && cursor === '1700000100') {
        responsePayload = buildFeedPage([{ id: '102', name: '沉底群 B', updateTime: 1700000050 }], 1700000050);
      } else if (box === 2) {
        responsePayload = buildFeedPage([{ id: '201', name: '已完成测试群', updateTime: 1690000000 }], 0);
      } else {
        responsePayload = buildFeedPage([], 0);
      }
      const wrapped = encodePacket({
        sid: packet.sid,
        payloadType: 1,
        cmd: 1000,
        status: 0,
        payload: responsePayload,
      });
      return new Response(new Uint8Array(wrapped), { status: 200 });
    };

    const client = new LarkProtocolClient({
      credentials: {
        region: 'feishu',
        cookies: { session: 'sess', swp_csrf_token: 'csrf' },
        savedAt: Date.now(),
        deviceId: 'dev-1',
        appKey: 'app',
        userId: 'u1',
        csrfToken: 'csrf',
        webAppId: '1161',
        account: { userId: 'u1', name: '示例用户' },
      },
      fetcher,
    });

    const all = await client.listChats({ maxInboxPages: 2, maxDonePages: 1, maxChats: 50 });
    assert.deepEqual(all.map(chat => chat.name), ['活跃群 A', '沉底群 B', '已完成测试群']);
    assert.equal(seenRequests.length, 3);

    seenRequests.length = 0;
    const stopped = await client.listChats({
      maxInboxPages: 5,
      maxDonePages: 2,
      stopWhen: pageChats => pageChats.some(chat => chat.name === '沉底群 B'),
    });
    assert.equal(seenRequests.length, 2);
    assert.ok(stopped.some(chat => chat.name === '沉底群 B'));
  });
});
