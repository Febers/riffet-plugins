import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { describe, it } from 'node:test';
import { EditBudget, StreamingReply } from './streaming.js';
import { isThreadUnsupported, ThreadProgressDelivery } from './thread-progress.js';
import { TransportError } from './transport/types.js';

const FIRST_TEXT = '首段正文'.repeat(10);
const SECRET = 'sk-test-abcdefghijklmnopqrstuvwxyz1234';
const MESSAGE_ID = 'streaming-message';
const REPLACEMENT_ID = 'replacement-message';

async function unexpectedResend(): Promise<never> {
  assert.fail('no replacement is needed');
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe('EditBudget', () => {
  it('debounces 30 non-space characters and bounds the wait for shorter or continuously changing text', () => {
    const budget = new EditBudget();
    assert.equal(budget.firstMessageDelay('字 '.repeat(29), 1_000, 1_000, 1_000), 2_200);
    assert.equal(budget.firstMessageDelay('字 '.repeat(30), 1_000, 1_100, 1_100), 400);
    assert.equal(budget.firstMessageDelay('字'.repeat(40), 1_000, 3_100, 3_100), 100);
  });

  it('runs the first three edits faster, raises later thresholds and preserves final and cleanup slots', () => {
    const budget = new EditBudget();
    budget.finishWrite(1_000);
    for (let i = 0; i < 3; i += 1) {
      assert.equal(budget.editDelay(139, 100, 1_000, 'intermediate'), undefined);
      assert.equal(budget.editDelay(140, 100, 1_000, 'intermediate'), 1_000);
      assert.equal(budget.takeEdit('intermediate'), true);
    }
    assert.equal(budget.editDelay(199, 100, 1_000, 'intermediate'), undefined);
    assert.equal(budget.editDelay(200, 100, 1_000, 'intermediate'), 2_200);
    assert.equal(budget.editDelay(2_000, 1_841, 1_000, 'intermediate'), undefined);
    assert.equal(budget.editDelay(2_000, 1_840, 1_000, 'intermediate'), 2_200);

    for (let i = 3; i < 10; i += 1) assert.equal(budget.takeEdit('intermediate'), true);
    assert.equal(budget.takeEdit('intermediate'), false);
    assert.equal(budget.editDelay(2_000, 2_000, 1_000, 'final'), 3_500);
    assert.equal(budget.takeEdit('final'), true);
    assert.equal(budget.takeEdit('final'), false);
    assert.equal(budget.takeEdit('cleanup'), true);
    assert.equal(budget.takeEdit('cleanup'), false);
  });
});

describe('StreamingReply', () => {
  it('keeps requests serial, coalesces progress and writes the signed final snapshot in place', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const sending = deferred<string>();
    const sends: string[] = [];
    const edits: string[] = [];
    const stream = new StreamingReply({
      resend: unexpectedResend,
      async send(text) { sends.push(text); return sending.promise; },
      async edit(id, text) { assert.equal(id, MESSAGE_ID); edits.push(text); },
    });

    stream.update('   ');
    t.mock.timers.tick(2_200);
    assert.deepEqual(sends, []);
    stream.update(FIRST_TEXT);
    t.mock.timers.tick(399);
    assert.deepEqual(sends, []);
    t.mock.timers.tick(1);
    assert.deepEqual(sends, [FIRST_TEXT]);
    stream.update('中间快照'.repeat(50));
    const latest = '最新快照'.repeat(60);
    stream.update(latest);
    t.mock.timers.tick(3_000);
    assert.deepEqual(edits, []);

    sending.resolve(MESSAGE_ID);
    await setImmediate();
    t.mock.timers.tick(999);
    assert.deepEqual(edits, []);
    t.mock.timers.tick(1);
    assert.deepEqual(edits, [latest]);
    await setImmediate();

    const signed = `${latest}\n\n— AI 替身`;
    const completion = stream.finish(signed);
    t.mock.timers.tick(1_000);
    assert.deepEqual(await completion, { status: 'sent', messageId: MESSAGE_ID });
    assert.deepEqual(sends, [FIRST_TEXT]);
    assert.deepEqual(edits, [latest, signed]);
  });

  it('returns an unsent result for a short turn without writing a preview', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const stream = new StreamingReply({
      resend: unexpectedResend,
      async send() { assert.fail('short turns go straight to normal delivery'); },
      async edit() { assert.fail('short turns never edit a message'); },
    });
    stream.update(FIRST_TEXT);
    t.mock.timers.tick(399);
    assert.deepEqual(await stream.finish('终稿'), { status: 'unsent' });
  });

  it('flushes a small tail after 1.5 seconds without growth and skips unchanged snapshots', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const edits: string[] = [];
    const stream = new StreamingReply({
      resend: unexpectedResend,
      async send() { return MESSAGE_ID; },
      async edit(_id, text) { edits.push(text); },
    });
    stream.update(FIRST_TEXT);
    t.mock.timers.tick(400);
    await setImmediate();
    stream.update(FIRST_TEXT + '加');
    t.mock.timers.tick(1_000);
    stream.update(FIRST_TEXT + '加字');
    t.mock.timers.tick(1_499);
    assert.deepEqual(edits, []);
    t.mock.timers.tick(1);
    assert.deepEqual(edits, [FIRST_TEXT + '加字']);
    await setImmediate();
    stream.update(FIRST_TEXT + '加字');
    t.mock.timers.tick(3_000);
    assert.equal(edits.length, 1);
    assert.equal((await stream.finish(FIRST_TEXT + '加字')).status, 'sent');
  });

  it('retries intermediate edits after 5, 10, 20 and 30 seconds and resets after success', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const editTimes: number[] = [];
    const failures = new Map([
      [1, new TransportError('HTTP 429', { retryable: false })],
      [2, new TransportError('503 Service Unavailable', { retryable: false })],
      [3, new Error('fetch timed out')],
      [4, new TransportError('connection reset')],
      [6, new Error('rate limit')],
    ]);
    const stream = new StreamingReply({
      resend: unexpectedResend,
      async send() { return MESSAGE_ID; },
      async edit() {
        editTimes.push(Date.now());
        const error = failures.get(editTimes.length);
        if (error) throw error;
      },
    });
    stream.update(FIRST_TEXT);
    t.mock.timers.tick(400);
    await setImmediate();
    const intermediate = FIRST_TEXT + '一'.repeat(200);
    stream.update(intermediate);
    t.mock.timers.tick(1_000);
    await setImmediate();
    assert.equal(editTimes.length, 1);

    for (const wait of [5_000, 10_000, 20_000, 30_000]) {
      const before: number = editTimes.length;
      t.mock.timers.tick(wait - 1);
      assert.equal(editTimes.length, before);
      t.mock.timers.tick(1);
      await setImmediate();
      assert.equal(editTimes.length, before + 1);
      assert.equal(editTimes[before] - editTimes[before - 1], wait);
    }

    const final = intermediate + '二'.repeat(200);
    stream.update(final);
    t.mock.timers.tick(3_500);
    await setImmediate();
    assert.equal(editTimes.length, 6);
    t.mock.timers.tick(4_999);
    assert.equal(editTimes.length, 6);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.equal(editTimes.length, 7);
    assert.equal((await stream.finish(final)).status, 'sent');
  });

  it('stops editing after permanent refusal and supplements the final answer even when recall fails', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const calls: string[] = [];
    const stream = new StreamingReply({
      async send() { return MESSAGE_ID; },
      async edit(id, text) {
        assert.equal(id, MESSAGE_ID);
        calls.push(text);
        throw new Error('message edit limit exceeded');
      },
      async recall(id) {
        assert.equal(id, MESSAGE_ID);
        calls.push('撤回');
        throw new Error('recall rejected');
      },
      async resend(text) { calls.push(text); return REPLACEMENT_ID; },
    });
    stream.update(FIRST_TEXT);
    t.mock.timers.tick(400);
    await setImmediate();
    const intermediate = FIRST_TEXT + '一'.repeat(100);
    stream.update(intermediate);
    t.mock.timers.tick(1_000);
    await setImmediate();
    stream.update(intermediate + '二'.repeat(100));
    t.mock.timers.tick(35_000);
    assert.deepEqual(calls, [intermediate]);

    const final = '完整回复';
    const result = await stream.finish(final);
    assert.deepEqual(await stream.finish(final), result);
    assert.equal(result.status, 'sent');
    assert.equal(result.messageId, REPLACEMENT_ID);
    assert.match(result.auditWarning ?? '', /撤回失败.*recall rejected/);
    assert.deepEqual(calls, [intermediate, '撤回', final]);
  });

  it('stops intermediate edits after a format rejection and tries the final payload in place', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const edits: string[] = [];
    const invalid = FIRST_TEXT + '格式错误'.repeat(20);
    const final = '完整回复';
    const stream = new StreamingReply({
      resend: unexpectedResend,
      async send() { return MESSAGE_ID; },
      async edit(_id, text) {
        edits.push(text);
        if (text === invalid) throw new TransportError('invalid format', { retryable: false });
      },
    });
    stream.update(FIRST_TEXT);
    t.mock.timers.tick(400);
    await setImmediate();
    stream.update(invalid);
    t.mock.timers.tick(1_000);
    await setImmediate();
    stream.update(invalid + '仍未完成'.repeat(20));
    t.mock.timers.tick(35_000);
    assert.deepEqual(edits, [invalid]);
    assert.deepEqual(await stream.finish(final), { status: 'sent', messageId: MESSAGE_ID });
    assert.deepEqual(edits, [invalid, final]);
  });

  it('retries final editing on temporary errors and then recalls and replaces the preview once', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const calls: string[] = [];
    const final = '完整回复\n\n— AI 替身';
    const stream = new StreamingReply({
      async send() { return MESSAGE_ID; },
      async edit(id, text) {
        assert.equal(id, MESSAGE_ID);
        assert.equal(text, final);
        calls.push('编辑');
        throw new TransportError('HTTP 503');
      },
      async recall(id) { assert.equal(id, MESSAGE_ID); calls.push('撤回'); },
      async resend(text) { calls.push(text); return REPLACEMENT_ID; },
    });
    stream.update(FIRST_TEXT);
    t.mock.timers.tick(400);
    await setImmediate();
    const completion = stream.finish(final);
    t.mock.timers.tick(1_000);
    await setImmediate();
    assert.deepEqual(calls, ['编辑']);
    t.mock.timers.tick(1_499);
    assert.deepEqual(calls, ['编辑']);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.deepEqual(calls, ['编辑', '编辑']);
    t.mock.timers.tick(2_999);
    assert.deepEqual(calls, ['编辑', '编辑']);
    t.mock.timers.tick(1);
    const result = await completion;
    assert.equal(result.status, 'sent');
    assert.equal(result.messageId, REPLACEMENT_ID);
    assert.deepEqual(calls, ['编辑', '编辑', '编辑', '撤回', final]);
  });

  it('records receipt uncertainty on a failed replacement after recall', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const stream = new StreamingReply({
      async send() { return MESSAGE_ID; },
      async edit() { throw new TransportError('message recalled', { retryable: false }); },
      async recall() {},
      async resend() { throw new TransportError('timeout', { uncertain: true }); },
    });
    stream.update(FIRST_TEXT);
    t.mock.timers.tick(400);
    await setImmediate();
    const completion = stream.finish('完整回复');
    t.mock.timers.tick(1_000);
    const outcome = await completion;
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.uncertain, true);
    assert.match(outcome.reason, /补发结果未知.*timeout/);
  });

  it('cleans up both messages if cancellation races a replacement after recall failed', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const sending = deferred<string>();
    const recalls: string[] = [];
    const stream = new StreamingReply({
      async send() { return MESSAGE_ID; },
      async edit() { throw new TransportError('edit limit exceeded', { retryable: false }); },
      async recall(id) {
        recalls.push(id);
        if (recalls.length === 1) throw new Error('recall failed');
      },
      async resend() { return sending.promise; },
    });
    stream.update(FIRST_TEXT);
    t.mock.timers.tick(400);
    await setImmediate();
    const completion = stream.finish('完整回复');
    t.mock.timers.tick(1_000);
    await setImmediate();
    assert.deepEqual(recalls, [MESSAGE_ID]);
    const cancellation = stream.cancel();
    sending.resolve(REPLACEMENT_ID);
    assert.equal((await completion).status, 'cancelled');
    assert.deepEqual(await cancellation, { status: 'cancelled', messageId: REPLACEMENT_ID });
    assert.deepEqual(recalls, [MESSAGE_ID, MESSAGE_ID, REPLACEMENT_ID]);
  });

  it('blocks sensitive progress before publishing and keeps it blocked when the final answer omits it', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const stream = new StreamingReply({
      resend: unexpectedResend,
      async send() { assert.fail('sensitive content must not be sent'); },
      async edit() { assert.fail('sensitive content must not be edited'); },
    });
    stream.update(FIRST_TEXT);
    t.mock.timers.tick(399);
    stream.update(`${FIRST_TEXT} ${SECRET}`);
    t.mock.timers.tick(3_000);

    const result = await stream.finish('已删除该字段。');
    assert.equal(result.status, 'blocked');
    assert.match(result.reason, /敏感凭据/);
    assert.match(result.answer, /sk-test-/);
    assert.equal(result.messageId, undefined);
  });

  it('waits for the first receipt before recalling a partial reply, and overwrites it if recall is rejected', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const sending = deferred<string>();
    const calls: string[] = [];
    const stream = new StreamingReply({
      resend: unexpectedResend,
      async send(text) { assert.equal(text, FIRST_TEXT); return sending.promise; },
      async recall(id) {
        calls.push(`recall ${id}`);
        throw new Error('recall rejected');
      },
      async edit(id, text, cleanup) {
        assert.equal(cleanup, true);
        assert.doesNotMatch(text, /sk-test|首段正文/);
        calls.push(`overwrite ${id}`);
      },
    });
    stream.update(FIRST_TEXT);
    t.mock.timers.tick(400);
    stream.update(`${FIRST_TEXT} ${SECRET}`);
    assert.deepEqual(calls, []);
    sending.resolve(MESSAGE_ID);
    await setImmediate();
    assert.deepEqual(calls, [`recall ${MESSAGE_ID}`, `overwrite ${MESSAGE_ID}`]);

    const result = await stream.finish(`完整回复 ${SECRET}`);
    assert.equal(result.status, 'blocked');
    assert.equal(result.messageId, MESSAGE_ID);
    assert.equal(result.cleanupError, undefined);
  });

  it('checks the fully formatted final answer and retains cleanup errors for audit', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const stream = new StreamingReply({
      resend: unexpectedResend,
      async send() { return MESSAGE_ID; },
      async edit(id, text, cleanup) {
        assert.equal(id, MESSAGE_ID);
        assert.equal(cleanup, true);
        assert.doesNotMatch(text, /sk-test-/);
        throw new Error(`gateway rejected ${SECRET}`);
      },
    });
    stream.update(FIRST_TEXT);
    t.mock.timers.tick(400);
    await setImmediate();
    const result = await stream.finish(`完整回复\n\n签名 ${SECRET}`);
    assert.equal(result.status, 'blocked');
    assert.match(result.reason, /敏感凭据/);
    assert.equal(result.messageId, MESSAGE_ID);
    assert.match(result.cleanupError ?? '', /未能撤回或覆盖/);
    assert.doesNotMatch(result.cleanupError ?? '', /sk-test-/);
  });

  it('lets the engine fall back only after an explicit first-send rejection', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    for (const failure of [new TransportError('rejected', { uncertain: false }), new Error('timeout')]) {
      const stream = new StreamingReply({
        resend: unexpectedResend,
        async send() { throw failure; },
        async edit() { assert.fail('the first receipt has no message id'); },
      });
      stream.update(FIRST_TEXT);
      t.mock.timers.tick(400);
      assert.equal((await stream.finish('终稿')).status, failure instanceof TransportError ? 'unsent' : 'failed');
    }
  });

  it('cleans up a published preview after policy changes', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const recalls: string[] = [];
    const stream = new StreamingReply({
      resend: unexpectedResend,
      async send() { return MESSAGE_ID; },
      async edit() { assert.fail('once blocked, recall is sufficient'); },
      async recall(id) { recalls.push(id); },
    });
    stream.update(FIRST_TEXT);
    t.mock.timers.tick(400);
    await setImmediate();
    stream.block('已切换到草稿审核');

    const final = await stream.finish('终稿');
    assert.equal(final.status, 'blocked');
    assert.equal(final.reason, '已切换到草稿审核');
    assert.deepEqual(recalls, [MESSAGE_ID]);
  });

  it('cancels while a final edit is in flight and exposes an unsuccessful cleanup', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const editing = deferred<void>();
    const calls: string[] = [];
    const stream = new StreamingReply({
      resend: unexpectedResend,
      async send() { return MESSAGE_ID; },
      async edit(id, text, cleanup) {
        assert.equal(id, MESSAGE_ID);
        calls.push(cleanup ? 'overwrite' : text);
        if (cleanup) throw new Error('edit rejected');
        return editing.promise;
      },
      async recall() { calls.push('recall'); throw new Error('recall rejected'); },
    });
    stream.update(FIRST_TEXT);
    t.mock.timers.tick(400);
    await setImmediate();
    const final = stream.finish('终稿');
    t.mock.timers.tick(1_000);
    const cancellation = stream.cancel();
    assert.deepEqual(calls, ['终稿']);
    editing.resolve();

    const result = await cancellation;
    assert.equal(result.status, 'cancelled');
    assert.match(result.cleanupError ?? '', /未能撤回或覆盖/);
    assert.deepEqual(await final, result);
    assert.deepEqual(await stream.cancel(), result);
    assert.deepEqual(calls, ['终稿', 'recall', 'overwrite']);
  });
});

describe('ThreadProgressDelivery', () => {
  it('keeps a short turn silent and leaves its reply style to the engine', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const progress = new ThreadProgressDelivery({
      async sendProgress() { assert.fail('no short-turn progress'); },
    });
    progress.update('Read file', 1);
    t.mock.timers.tick(9_999);
    assert.equal(await progress.finish(), undefined);
    t.mock.timers.tick(50_000);
  });

  it('uses trigger time, keeps reports in the same thread, and publishes at most three changed stages', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    t.mock.timers.tick(7_000);
    const calls: [string, string, number][] = [];
    const progress = new ThreadProgressDelivery({
      startedAt: Date.now() - 7_000,
      async sendProgress(text, style, index) { calls.push([text, style, index]); return `progress-${index}`; },
    });
    progress.update('Read file', 1);
    t.mock.timers.tick(2_999);
    assert.deepEqual(calls, []);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.deepEqual(calls, [['正在处理中 · 读取资料（发 /stop 可停止）', 'thread', 1]]);

    progress.update('Read file', 1);
    t.mock.timers.tick(20_000);
    assert.equal(calls.length, 1);
    progress.update('Search', 1);
    t.mock.timers.tick(0);
    await setImmediate();
    assert.deepEqual(calls[1], ['正在处理中 · 搜索资料', 'thread', 2]);
    progress.update(`run /home/private/args ${SECRET}`, 2);
    t.mock.timers.tick(19_999);
    assert.equal(calls.length, 2);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.deepEqual(calls[2], ['正在处理中 · 思考中 · 第 2 步', 'thread', 3]);

    progress.update('Edit file', 3);
    t.mock.timers.tick(20_000);
    assert.equal(calls.length, 3);
    assert.equal(await progress.finish(), 'thread');
  });

  it('switches to quote after an explicit rejection and sends no more progress', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const styles: string[] = [];
    const progress = new ThreadProgressDelivery({
      async sendProgress(_text, style) {
        styles.push(style);
        if (style === 'thread') throw new TransportError('topic not supported', { uncertain: false });
        return 'quoted-progress';
      },
    });
    t.mock.timers.tick(10_000);
    await setImmediate();
    progress.update('Write file', 5);
    t.mock.timers.tick(50_000);
    assert.deepEqual(styles, ['thread', 'quote']);
    assert.equal(await progress.finish(), 'quote');
    assert.equal(isThreadUnsupported(new TransportError('topic not supported', { uncertain: true })), false);
    assert.equal(isThreadUnsupported(new Error('thread send failed: HTTP 503')), false);
  });

  it('keeps repeated summaries for the same visible stage and step quiet', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const messages: string[] = [];
    const progress = new ThreadProgressDelivery({
      async sendProgress(text) { messages.push(text); return 'progress'; },
    });
    progress.update('run /home/private/one', 1);
    t.mock.timers.tick(10_000);
    await setImmediate();
    progress.update('run /home/private/two', 1);
    t.mock.timers.tick(20_000);
    assert.deepEqual(messages, ['正在处理中 · 思考中（发 /stop 可停止）']);
    progress.update('run /home/private/two', 2);
    t.mock.timers.tick(0);
    assert.equal(messages[1], '正在处理中 · 思考中 · 第 2 步');
    await progress.finish();
  });

  it('waits for an in-flight progress receipt before choosing the final reply style', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const sending = deferred<string>();
    const progress = new ThreadProgressDelivery({ async sendProgress() { return sending.promise; } });
    t.mock.timers.tick(10_000);
    let resolved = false;
    const finish = progress.finish().then(style => { resolved = true; return style; });
    await setImmediate();
    assert.equal(resolved, false);
    assert.equal(progress.canPublish, false);
    sending.resolve('thread-progress');
    assert.equal(await finish, 'thread');
  });
});
