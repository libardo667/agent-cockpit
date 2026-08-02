# Agent Cockpit

An interactive terminal client for coding agents. The MVP speaks the native Codex App Server protocol and keeps prompts, plans, tool activity, worktree state, approvals, and evidence visible at once.

```bash
npm install
npm run build
npm link
agent-cockpit -C /path/to/repository
```

By default the client uses a compatible shared Codex App Server daemon when one is running and otherwise starts a private server. Use `--shared` to require the shared daemon, or `--private` to isolate the session.

`--shared` also provides Codex Remote continuity. Cockpit-created threads have been observed and continued from the Codex phone experience. The cockpit does not configure device pairing itself.

Keys:

- `Enter`: send a prompt or steer the active turn
- `Esc` or `Ctrl-C` while working: interrupt the turn
- `Ctrl-C` while idle: exit
- `Ctrl-T`: browse and resume recent Codex threads across workspaces
- `Up` / `Down` or mouse wheel: scroll the complete, untruncated transcript
- `Page Up` / `Page Down`: jump by a transcript viewport; `Home` / `End`: oldest / latest
- Approval prompt: `a` once, `s` for the session, `d` decline, `x` cancel
- Agent question: number to choose an option, or type an answer and press `Enter`

The terminal tab title follows the selected workspace and shows whether its turn is running or idle.

Current boundary: Codex is the implemented provider. Claude Code support is represented by the provider interface but does not yet have a transport adapter.
