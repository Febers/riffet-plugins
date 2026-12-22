import { scanSensitiveContent } from './guard.js';
import { TransportError } from './transport/types.js';

export const THREAD_PROGRESS_INITIAL_MS = 10_000;
const THREAD_PROGRESS_INTERVAL_MS = 20_000;
const MAX_PROGRESS_MESSAGES = 3;

type ProgressReplyStyle = 'thread' | 'quote';

interface ThreadProgressOptions {
  startedAt?: number;
  sendProgress(text: string, style: ProgressReplyStyle, index: number): Promise<string>;
}

interface ProgressStage {
  label: string;
  step: number;
}

// activeTool can be a command or a title containing tool arguments. Only publish fixed labels.
const TOOL_LABELS = new Map([
  ['read', '读取资料'], ['read file', '读取资料'], ['read_file', '读取资料'],
  ['search', '搜索资料'], ['web search', '搜索资料'], ['web_search', '搜索资料'],
  ['edit', '编辑文件'], ['edit file', '编辑文件'], ['edit_file', '编辑文件'],
  ['write', '写入文件'], ['write file', '写入文件'], ['write_file', '写入文件'],
  ['bash', '执行任务'], ['exec_command', '执行任务'],
]);

export function isThreadUnsupported(error: unknown): boolean {
  if (error instanceof TransportError && error.options.uncertain === true) return false;
  const message = error instanceof Error ? error.message : String(error);
  return /thread|topic|话题|话題/i.test(message)
    && !/timeout|timed? out|rate.?limit|server error|(?:HTTP|status|code)\s*[:=]?\s*5\d{2}|\b429\b|超时|限频/i.test(message)
    && /unsupported|not.{0,20}(?:supported|allowed|found)|invalid|disabled|cannot|can.t|forbidden|不支持|不允许|不能|无法|不存在|无效|不可|未开启/i.test(message);
}

/** Publishes short, bounded progress reports. The engine owns the actual final reply. */
export class ThreadProgressDelivery {
  private readonly firstProgressAt: number;
  private current: ProgressStage = { label: '思考中', step: 0 };
  private lastReported?: ProgressStage;
  private lastSentAt = 0;
  private progressCount = 0;
  private replyStyle?: ProgressReplyStyle;
  private stopped = false;
  private finishing = false;
  private inFlight?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly options: ThreadProgressOptions) {
    this.firstProgressAt = (options.startedAt ?? Date.now()) + THREAD_PROGRESS_INITIAL_MS;
    this.schedule();
  }

  get canPublish(): boolean {
    return !this.finishing;
  }

  update(toolName?: string, stepCount?: number): void {
    if (!this.canPublish || this.stopped || this.progressCount >= MAX_PROGRESS_MESSAGES) return;
    const tool = toolName?.trim().toLowerCase() ?? '';
    const label = TOOL_LABELS.get(tool) ?? '思考中';
    const step = typeof stepCount === 'number' && Number.isSafeInteger(stepCount)
      ? Math.max(stepCount, this.current.step) : this.current.step;
    this.current = { label, step };
    this.schedule();
  }

  async finish(): Promise<ProgressReplyStyle | undefined> {
    this.finishing = true;
    clearTimeout(this.timer);
    await this.inFlight;
    return this.replyStyle;
  }

  async cancel(): Promise<void> {
    await this.finish();
  }

  private schedule(): void {
    clearTimeout(this.timer);
    if (!this.canPublish || this.stopped || this.inFlight || this.progressCount >= MAX_PROGRESS_MESSAGES) return;
    const last = this.lastReported;
    if (last?.label === this.current.label && last.step >= this.current.step) return;

    const due = last ? this.lastSentAt + THREAD_PROGRESS_INTERVAL_MS : this.firstProgressAt;
    this.timer = setTimeout(() => {
      // Yield scheduling to a timer even when overdue, so construction and same-tick finish can complete first.
      if (!this.canPublish) return;
      const stage = this.current;
      const index = ++this.progressCount;
      this.inFlight = this.publish(stage, index).finally(() => {
        this.inFlight = undefined;
        this.schedule();
      });
    }, Math.max(0, due - Date.now()));
    this.timer.unref?.();
  }

  private async publish(stage: ProgressStage, index: number): Promise<void> {
    const label = index > 1 && stage.step > (this.lastReported?.step ?? 0)
      ? `${stage.label} · 第 ${stage.step} 步` : stage.label;
    const text = index === 1 ? `正在处理中 · ${label}（发 /stop 可停止）` : `正在处理中 · ${label}`;
    if (scanSensitiveContent(text).length) return;
    try {
      const id = await this.options.sendProgress(text, 'thread', index);
      if (!id) {
        this.stopped = true;
        return;
      }
      this.replyStyle = 'thread';
      this.lastReported = stage;
      this.lastSentAt = Date.now();
    } catch (error) {
      this.stopped = true;
      if (!isThreadUnsupported(error)) return;
      this.replyStyle = 'quote';
      if (!this.canPublish) return;
      try {
        await this.options.sendProgress(text, 'quote', index);
      } catch {
        // The final reply still uses quote if the fallback progress could not be sent.
      }
    }
  }
}
