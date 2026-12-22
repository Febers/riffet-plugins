# Lark Twin

Send `/ai summarize this` in a watched Feishu or Lark conversation to run a Riffet member or agent with recent chat context. If the instruction quotes an older message, the twin tries to fetch the original from the same chat. Group replies go to the Riffet Inbox for review by default. Direct messages default to sending as yourself.

## Twin Settings

Choose a team member or an agent in the executor picker. Project members can use a bound project. Agents can use a specific project and model. Members use their own model unless you override it.

Each chat can override the executor, delivery, reply style, context reuse, prompt, signature, context length, trigger prefixes, streaming and self-mentions. Other fields follow the global settings. When someone mentions you in a group, an optional rule creates an Inbox draft that always requires review. A sender filter accepts IDs or names.

This plugin connects over the unofficial Feishu/Lark Web protocol (supporting `feishu.cn` and `larksuite.com`) via QR sign-in or an imported cookie. Credentials stay on the machine running the plugin. Do not enable another Lark Twin variant on the same account at the same time to avoid duplicate triggers.

### Context reuse

| Option | Behavior |
| --- | --- |
| Per thread | Same thread shares one Riffet conversation; /new resets |
| Shared per chat | Whole chat shares one Riffet conversation; /new resets |
| Fresh each time | Starts a blank conversation each time with only recent chat context |
| Member main chat | Routes into a standing member's main chat; otherwise per thread |

### Streaming

Streaming defaults to **Off**. Previously enabled streaming settings map to **Edit in place**.

| Mode | Direct replies |
| --- | --- |
| Off | Send the complete reply once. |
| Edit in place | Publish a preview and update it as the answer grows or pauses. Short turns send one final message. Lark marks updated previews as edited. A failed final edit is retried on transient errors. If it still fails, the twin attempts to recall the preview and sends the full answer separately. |
| Thread progress | Show a typing reaction. Turns under 10 seconds use the chat’s normal reply style. Longer turns post progress in the original message’s thread and deliver the answer there. Up to two further updates follow tool or step changes, at least 20 seconds apart. A chat that rejects threads gets a quoted reply. |

Suspected credentials send the answer to the Inbox for review. The twin attempts to recall a published answer preview or overwrite it if recall fails.

## Chat commands

| Send as yourself | Result |
| --- | --- |
| `/status` | Show the effective policy and active run count for this chat |
| `/stop`, `/停止`, `/停` | Stop waiting and delivering for this chat. A submitted agent turn can be stopped in its Riffet session. |
| `/new` | Clear the current thread or chat session binding |
| `/ai @Member question` | Route this turn to the member with that unique name |
| `/ai? question`, `/ai! question` | Draft this turn or request direct delivery. Suspected credentials still require review. |

Self-mentions are enabled by default. Mention your own account using Lark’s mention picker to give an instruction. You can combine it with a prefix or a command such as `/停`. A typed display name alone will not trigger a turn.

A word prefix alone (such as `/ai`, `!ai`, `/ai!` or `/ai?`) or a self-mention alone uses the quoted message or recent chat context as the instruction’s background. With neither, the twin stays silent. A bare punctuation prefix such as `!` still needs an instruction.

Default prefixes are `/ai`, `!ai` and `!`. Custom prompts can use `{{chat}}`, `{{context}}` and `{{prompt}}`.

## Lark Twin page

Everything lives in the **Lark Twin** plugin page: running tasks and drafts awaiting review (when any), connection and sign-in, watched chats and **All chats**, common defaults, plus subpages for **More defaults** and **History**. Tasks, drafts, and history entries open their Riffet conversation. A draft can be edited, sent with or without its signature, or discarded.
