import { scanSensitiveContent } from './guard.js';
import { TransportError } from './transport/types.js';

const FIRST_MESSAGE_CHARS = 30;
const FIRST_MESSAGE_DEBOUNCE_MS = 400;
const FIRST_MESSAGE_MAX_WAIT_MS = 2_200;
const EDIT_FAST_COUNT = 3;
const EDIT_FAST_INTERVAL_MS = 1_000;
const EDIT_FAST_MIN_CHARS = 40;
const EDIT_MIN_INTERVAL_MS = 2_200;
const EDIT_MAX_INTERVAL_MS = 3_500;
const EDIT_INTERVAL_STEP_MS = 220;
const EDIT_MIN_CHARS = 100;
export const EDIT_TRAILING_MS = 1_500;
const LONG_MESSAGE_CHARS = 2_000;
const LONG_MESSAGE_EDIT_MIN_CHARS = 160;
const MAX_EDITS = 12;
const EDIT_BACKOFF_INITIAL_MS = 5_000;
const EDIT_BACKOFF_MAX_MS = 30_000;
const FINAL_RETRY_MS = [1_500, 3_000] as const;
const HIDDEN_REPLY = '已隐藏替身回复。';

type EditPurpose = 'intermediate' | 'final' | 'cleanup';

export class EditBudget {
  private attempts = 0;
  private lastWriteFinishedAt = 0;

  firstMessageDelay(text: string, firstContentAt: number, lastChangeAt: number, now: number): number {
    const waited = firstContentAt + FIRST_MESSAGE_MAX_WAIT_MS;
    const debounced = lastChangeAt + FIRST_MESSAGE_DEBOUNCE_MS;
    if (now >= waited) return 0;
    let chars = 0;
    for (const char of text) {
      if (char.trim() && ++chars >= FIRST_MESSAGE_CHARS) {
        return Math.max(0, Math.min(waited, debounced) - now);
      }
    }
    return waited - now;
  }

  editDelay(
    length: number, previousLength: number, now: number, purpose: 'intermediate' | 'final', lastChangeAt?: number,
  ): number | undefined {
    if (!this.canEdit(purpose)) return undefined;
    const fast = this.attempts < EDIT_FAST_COUNT;
    const interval = fast ? EDIT_FAST_INTERVAL_MS
      : Math.min(EDIT_MAX_INTERVAL_MS, EDIT_MIN_INTERVAL_MS + EDIT_INTERVAL_STEP_MS * (this.attempts - EDIT_FAST_COUNT));
    let due = this.lastWriteFinishedAt + interval;
    if (purpose === 'intermediate') {
      if (length <= previousLength) return undefined;
      const minChars = fast ? EDIT_FAST_MIN_CHARS
        : length >= LONG_MESSAGE_CHARS ? LONG_MESSAGE_EDIT_MIN_CHARS : EDIT_MIN_CHARS;
      if (length - previousLength < minChars) {
        if (lastChangeAt === undefined) return undefined;
        due = Math.max(due, lastChangeAt + EDIT_TRAILING_MS);
      }
    }
    return Math.max(0, due - now);
  }

  takeEdit(purpose: EditPurpose): boolean {
    if (!this.canEdit(purpose)) return false;
    this.attempts += 1;
    return true;
  }

  finishWrite(now: number): void {
    this.lastWriteFinishedAt = now;
  }

  private canEdit(purpose: EditPurpose): boolean {
    // An emergency overwrite after failed recall can race even the final edit.
    const reserved = purpose === 'intermediate' ? 2 : purpose === 'final' ? 1 : 0;
    return this.attempts < MAX_EDITS - reserved;
  }
}

interface CleanupResult {
  messageId?: string;
  cleanupError?: string;
}

export type StreamingResult =
  | { status: 'sent'; messageId: string; auditWarning?: string }
  | { status: 'unsent' }
  | { status: 'failed'; reason: string; messageId?: string; uncertain?: boolean }
  | ({ status: 'blocked'; answer: string; reason: string } & CleanupResult)
  | ({ status: 'cancelled' } & CleanupResult);

interface StreamingDelivery {
  send(text: string): Promise<string>;
  /** Sends the final answer with an independent, stable outbound id. */
  resend(text: string): Promise<string>;
  edit(messageId: string, text: string, cleanup?: boolean): Promise<void>;
  recall?(messageId: string): Promise<void>;
}

function errorDetail(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return scanSensitiveContent(detail).length ? '网关错误包含疑似敏感凭据' : detail;
}

function classifyEditError(error: unknown): 'transient' | 'rejected' | 'uneditable' {
  const detail = error instanceof Error ? error.message : String(error);
  if (/(?:rate.?limit|too many requests|throttl|timeout|timed? out|限频|频率|超时)/i.test(detail)) return 'transient';
  const httpStatus = error instanceof Error && 'httpStatus' in error ? error.httpStatus : undefined;
  const http = httpStatus ?? Number(detail.match(/(?:^\s*|\b(?:http|status|code)\s*[:=]?\s*)([45]\d{2})\b/i)?.[1]);
  if (/\b429\b/.test(detail) || typeof http === 'number' && (http >= 500 || [408, 425, 429].includes(http))) return 'transient';
  if (http === 404 || http === 410
    || /edit[ _-]?(?:limit|count exceeded)|maximum number of edits|message.{0,32}(?:deleted|recalled|revoked|not found)/i.test(detail)
    || /(?:已|被)撤回|消息.{0,8}(?:不存在|删除|撤回)|编辑.{0,12}(?:次数|上限)/.test(detail)) return 'uneditable';
  if (error instanceof TransportError && error.options.retryable === false
    || typeof http === 'number' && http >= 400 && http < 500
    || /edit[ _-]?not[ _-]?allowed|(?:cannot|can.t|unable to) edit|invalid[ _-](?:argument|parameter|format|message[ _-]id)/i.test(detail)
    || /(?:不可|无法|不允许|不支持)编辑|(?:参数|格式|消息 ID).{0,8}(?:无效|错误)|无效.{0,8}(?:参数|格式|消息 ID)/i.test(detail)) return 'rejected';
  return 'transient';
}

/** One stream per agent turn. Progress updates are complete snapshots of the answer so far. */
export class StreamingReply {
  private readonly budget = new EditBudget();
  private resolveResult!: (result: StreamingResult) => void;
  private readonly result = new Promise<StreamingResult>(resolve => { this.resolveResult = resolve; });
  private timer?: ReturnType<typeof setTimeout>;
  private inFlight = false;
  private done = false;
  private cancelled = false;
  private blocked?: { answer: string; reason: string };
  private latest = '';
  private firstContentAt?: number;
  private lastChangeAt = 0;
  private finalText?: string;
  private messageId?: string;
  private replacementId?: string;
  private lastPublished = '';
  private sendAttempted = false;
  private uncertainSend?: string;
  private intermediateEditUnconfirmed = false;
  private intermediateEditRejected = false;
  private permanentEditFailure?: string;
  private editBackoffMs = 0;
  private editRetryAt = 0;
  private finalEditError?: string;
  private finalRetries = 0;
  private finalRetryAt?: number;

  constructor(private readonly delivery: StreamingDelivery) {}

  get canPublish(): boolean {
    return !this.done && !this.cancelled && !this.blocked;
  }

  update(answer: string): void {
    if (!this.canPublish || this.finalText !== undefined) return;
    const text = answer.trim();
    if (text === this.latest || this.blockIfSensitive(text)) return;
    this.latest = text;
    this.lastChangeAt = Date.now();
    this.firstContentAt = text ? this.firstContentAt ?? this.lastChangeAt : undefined;
    this.schedule();
  }

  /** A live configuration change can revoke publication after the turn has started. */
  block(reason: string): void {
    if (this.canPublish) this.setBlocked(this.latest, reason);
  }

  /** The engine supplies the complete, signed text for the final edit. */
  finish(outbound: string): Promise<StreamingResult> {
    if (!this.canPublish || this.finalText !== undefined) return this.result;
    const text = outbound.trim();
    if (!text) return this.cancel();
    if (!this.blockIfSensitive(text)) {
      this.finalText = text;
      this.schedule();
    }
    return this.result;
  }

  cancel(): Promise<StreamingResult> {
    if (!this.done) {
      this.cancelled = true;
      this.schedule();
    }
    return this.result;
  }

  private blockIfSensitive(text: string): boolean {
    const hits = scanSensitiveContent(text);
    if (!hits.length) return false;
    const labels = hits.map(hit => hit.label).join('、');
    this.setBlocked(text, `检测到疑似敏感凭据（${labels}），已强制转为人工审核`);
    return true;
  }

  private setBlocked(answer: string, reason: string): void {
    this.blocked = { answer, reason };
    this.schedule();
  }

  private schedule(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.inFlight || this.done) return;
    if (this.blocked || this.cancelled) {
      void this.run(async () => {
        const cleanup = await this.cleanup();
        this.complete(this.blocked
          ? { status: 'blocked', ...this.blocked, ...cleanup }
          : { status: 'cancelled', ...cleanup });
      });
      return;
    }

    const now = Date.now();
    const messageId = this.messageId;
    const finalText = this.finalText;
    if (finalText !== undefined) {
      if (this.uncertainSend) {
        this.complete({ status: 'failed', reason: this.uncertainSend, uncertain: true });
        return;
      }
      if (!messageId) {
        this.complete({ status: 'unsent' });
        return;
      }
      if (finalText === this.lastPublished && !this.intermediateEditUnconfirmed) {
        this.complete({ status: 'sent', messageId });
        return;
      }
      const budgetDelay = this.budget.editDelay(finalText.length, this.lastPublished.length, now, 'final');
      const terminalError = this.permanentEditFailure ?? (this.finalRetryAt === undefined ? this.finalEditError : undefined);
      if (terminalError || budgetDelay === undefined) {
        const reason = terminalError ?? this.finalEditError ?? '流式终稿编辑额度已用尽';
        void this.run(() => this.replacePreview(messageId, finalText, reason));
        return;
      }
      const delay = this.finalRetryAt === undefined ? budgetDelay : this.finalRetryAt - now;
      if (delay > 0) this.wait(delay);
      else void this.run(() => this.edit(messageId, finalText, 'final'));
      return;
    }

    if (messageId) {
      if (this.intermediateEditRejected) return;
      const budgetDelay = this.budget.editDelay(this.latest.length, this.lastPublished.length, now, 'intermediate', this.lastChangeAt);
      if (budgetDelay === undefined) return;
      const delay = Math.max(budgetDelay, this.editRetryAt - now);
      if (delay > 0) this.wait(delay);
      else void this.run(() => this.edit(messageId, this.latest, 'intermediate'));
    } else if (!this.sendAttempted && this.firstContentAt !== undefined) {
      const delay = this.budget.firstMessageDelay(this.latest, this.firstContentAt, this.lastChangeAt, now);
      if (delay > 0) this.wait(delay);
      else void this.run(() => this.send(this.latest));
    }
  }

  private wait(delay: number): void {
    this.timer = setTimeout(() => this.schedule(), delay);
    if (this.finalText === undefined) this.timer.unref?.();
  }

  private async run(operation: () => Promise<void>): Promise<void> {
    this.inFlight = true;
    try {
      await operation();
    } finally {
      this.inFlight = false;
      this.schedule();
    }
  }

  private async send(text: string): Promise<void> {
    if (this.blockIfSensitive(text)) return;
    this.sendAttempted = true;
    try {
      this.messageId = await this.delivery.send(text) || undefined;
      if (this.messageId) this.lastPublished = text;
      else this.uncertainSend = '首条流式消息缺少消息 ID，发送结果未知';
    } catch (error) {
      if (!(error instanceof TransportError && error.options.uncertain === false)) {
        this.uncertainSend = `首条流式消息发送结果未知（${errorDetail(error)}）`;
      }
    } finally {
      this.budget.finishWrite(Date.now());
    }
  }

  private async edit(messageId: string, text: string, purpose: 'intermediate' | 'final'): Promise<void> {
    if (this.blockIfSensitive(text) || !this.budget.takeEdit(purpose)) return;
    try {
      await this.delivery.edit(messageId, text);
      this.lastPublished = text;
      this.intermediateEditUnconfirmed = false;
      this.editBackoffMs = 0;
      this.editRetryAt = 0;
      if (purpose === 'final' && this.canPublish) this.complete({ status: 'sent', messageId });
    } catch (error) {
      if (!this.canPublish) return;
      const failure = classifyEditError(error);
      if (purpose === 'final') {
        this.finalEditError = `流式终稿编辑失败（${errorDetail(error)}）`;
        const retry = failure === 'transient' ? FINAL_RETRY_MS[this.finalRetries] : undefined;
        this.finalRetryAt = retry === undefined ? undefined : Date.now() + retry;
        if (retry !== undefined) this.finalRetries += 1;
      } else {
        this.intermediateEditUnconfirmed = true;
        if (failure !== 'transient') {
          this.intermediateEditRejected = true;
          if (failure === 'uneditable') this.permanentEditFailure = `流式预览无法继续编辑（${errorDetail(error)}）`;
        } else {
          this.editBackoffMs = Math.min(EDIT_BACKOFF_MAX_MS, this.editBackoffMs * 2 || EDIT_BACKOFF_INITIAL_MS);
          this.editRetryAt = Date.now() + this.editBackoffMs;
        }
      }
    } finally {
      this.budget.finishWrite(Date.now());
    }
  }

  private async replacePreview(messageId: string, text: string, reason: string): Promise<void> {
    let recallError: string | undefined;
    try {
      if (!this.delivery.recall) throw new Error('当前通道不支持撤回');
      await this.delivery.recall(messageId);
      this.messageId = undefined;
    } catch (error) {
      recallError = `流式预览撤回失败（${errorDetail(error)}）`;
    }
    if (!this.canPublish || this.blockIfSensitive(text)) return;

    try {
      const replacementId = await this.delivery.resend(text);
      if (!replacementId) throw new TransportError('未收到消息 ID', { uncertain: true });
      this.replacementId = replacementId;
      if (this.canPublish) {
        const auditWarning = recallError ? `已补发完整终稿。${recallError}` : '流式预览无法写入终稿，已撤回并补发';
        this.complete({ status: 'sent', messageId: replacementId, auditWarning });
      }
    } catch (error) {
      const uncertain = !(error instanceof TransportError && error.options.uncertain === false);
      const resendError = `完整终稿补发${uncertain ? '结果未知' : '失败'}（${errorDetail(error)}）`;
      if (uncertain) this.uncertainSend = resendError;
      if (this.canPublish) this.complete({
        status: 'failed', messageId: this.messageId, reason: [resendError, reason, recallError].filter(Boolean).join('。'), uncertain,
      });
    }
  }

  private async cleanup(): Promise<CleanupResult> {
    const preview = this.messageId ? await this.cleanupMessage(this.messageId, this.budget) : {};
    const replacement = this.replacementId && this.replacementId !== this.messageId
      ? await this.cleanupMessage(this.replacementId) : {};
    const uncertain = this.uncertainSend ? `${this.uncertainSend}，无法清理可能已发出的消息` : '';
    const cleanupError = [uncertain, preview.cleanupError, replacement.cleanupError].filter(Boolean).join('。');
    return { ...preview, ...replacement, ...(cleanupError ? { cleanupError } : {}) };
  }

  private async cleanupMessage(messageId: string, budget?: EditBudget): Promise<CleanupResult> {
    if (this.delivery.recall) {
      try {
        await this.delivery.recall(messageId);
        return { messageId };
      } catch {
        // A rejected recall must not prevent an immediate safety overwrite.
      }
    }
    if (scanSensitiveContent(HIDDEN_REPLY).length) return { messageId, cleanupError: '脱敏提示未通过安全检查' };
    if (budget && !budget.takeEdit('cleanup')) return { messageId, cleanupError: '流式消息无法撤回，编辑额度已用尽' };
    try {
      await this.delivery.edit(messageId, HIDDEN_REPLY, true);
      return { messageId };
    } catch (error) {
      return { messageId, cleanupError: `流式消息未能撤回或覆盖（${errorDetail(error)}）` };
    }
  }

  private complete(result: StreamingResult): void {
    this.done = true;
    this.resolveResult(result);
  }
}
