# session-recap

A Claude Code plugin that tells you where you left off. It reads your previous
conversation in a project, gives you a short summary, and highlights anything
that was left pending.

```
> /session-recap:recap

Last conversation: "Invoice export feature", my-app, 12 Dec 2026 14:57

What it was about: ...
What got done:     ...
⚠️ Pending:
  - **API key on the server** – waiting on a reply from the server admin
  - **Export changes are not pushed** – waiting on your go-ahead
Suggested next step: ...
```

## Install

In Claude Code:

```
/plugin marketplace add Laser-Power-Infra/claude-session-recap
/plugin install session-recap@laser-power-infra
```

Or try it without installing:

```
claude --plugin-dir path/to/claude-session-recap
```

## Use

| You type | You get |
| --- | --- |
| `/session-recap:recap` | The last conversation in the current project |
| `/session-recap:recap 2` | The conversation before that |
| `/session-recap:recap my-app` | The last conversation in a project whose folder matches "my-app" |
| `/session-recap:recap all` | The last conversation in any project |
| `/session-recap:recap list` | A list of recent conversations to choose from |

You can also just ask: "where did we leave off?", "what is still pending from
last time?" Claude picks the skill up on its own.

## What counts as pending

- The conversation was cut off mid-task, or your last prompt got no reply.
- A request that was never finished, or a question from Claude you never answered.
- Todo items not marked done.
- Work waiting on someone else: a key, an approval, a reply, a deploy.
- Work made but not delivered: unpushed changes, an unsent draft, a failing test.

Items the record does not settle are marked "(not sure)" instead of guessed.

## How it works

Claude Code keeps every conversation as a transcript file under
`~/.claude/projects/`. Those files can be hundreds of megabytes, far too big for
Claude to read. `scripts/recap.ps1` streams the transcript and prints a compact
digest: your prompts, Claude's replies, the last todo list, the files that were
edited, and how the session ended. The `recap` skill then tells Claude how to
turn that digest into the summary.

The script only reads files. Nothing is modified, and nothing leaves your
machine apart from the digest going to Claude as part of your conversation.

You can run the script yourself:

```
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/recap.ps1 -List -All
```

## Claude in the browser (claude.ai)

Claude Code plugins do not run in claude.ai chats, and those chats are stored
on Anthropic's servers, not on your computer. For them this repo carries a
second, separate skill: [`claude-ai/recap-last-chat`](claude-ai/recap-last-chat/SKILL.md).
It does the same job using claude.ai's own past-chat search.

1. Download [`claude-ai/recap-last-chat.zip`](claude-ai/recap-last-chat.zip).
2. In claude.ai open **Settings > Capabilities**. Turn on **Code execution and
   file creation** (skills need it) and **Search and reference chats**.
3. Under **Skills**, choose **Upload skill** and pick the zip.
4. In any chat or project, ask "recap my last chat" or "what is pending from
   last time?".

Inside a project it recaps that project's last chat. Past-chat search is only
on paid plans.

## Requirements and limits

- The plugin works in Claude Code in the terminal, the desktop app and the IDE
  extensions, for conversations that ran on this computer. Sessions that ran
  in the cloud (Claude Code on the web) keep their history there, so the plugin
  cannot see them.
- It needs PowerShell. Windows has it built in; on macOS or Linux install
  [PowerShell 7](https://learn.microsoft.com/powershell/scripting/install/installing-powershell) (`pwsh`).
- Claude Code deletes old transcripts after its retention period (30 days by
  default), so older conversations cannot be recapped.

## License

MIT
