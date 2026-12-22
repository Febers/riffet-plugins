import type { PluginPageOption } from '@riffet/plugin-api';
import type { SessionStrategy } from './types.js';

export const sessionLabel = (zh: boolean): string => zh ? '上下文复用' : 'Context reuse';

export function sessionOptions(zh: boolean): (PluginPageOption & { value: SessionStrategy; detail: string })[] {
  return [
    {
      value: 'per-thread',
      label: zh ? '按话题续聊' : 'Per thread',
      detail: zh ? '同话题共用一段 Riffet 对话，新话题重开，发 /new 重置' : 'Same thread shares one Riffet conversation; /new resets',
    },
    {
      value: 'per-chat',
      label: zh ? '整群共享' : 'Shared per chat',
      detail: zh ? '整个群一直共用同一段 Riffet 对话，发 /new 重置' : 'Whole chat shares one Riffet conversation; /new resets',
    },
    {
      value: 'fresh',
      label: zh ? '每次新会话' : 'Fresh each time',
      detail: zh ? '每次触发新开空白对话，仅带本次群聊上下文' : 'Starts a blank conversation each time with only recent chat context',
    },
    {
      value: 'member-main',
      label: zh ? '接入成员主会话' : 'Member main chat',
      detail: zh ? '仅常驻团队成员生效，直接接进其主对话；否则按话题续聊' : "Routes into a standing member's main chat; otherwise per thread",
    },
  ];
}
