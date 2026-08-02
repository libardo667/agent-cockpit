# Agent Cockpit

An interactive terminal client for coding agents. The MVP speaks the native Codex App Server protocol and keeps prompts, plans, tool activity, worktree state, approvals, and evidence visible at once.

```bash
npm install
npm run build
npm link
agent-cockpit -C /path/to/repository
```

By default the client uses a compatible shared Codex App Server daemon when one is running and otherwise starts a private server. Use `--shared` to require the shared daemon, or `--private` to isolate the session.

`--shared` is also the intended integration point for Codex Remote continuity. This MVP does not configure mobile pairing or claim that a cockpit-created thread is visible on a phone until that path has been tested end to end.

Keys:

- `Enter`: send a prompt or steer the active turn
- `Esc` or `Ctrl-C` while working: interrupt the turn
- `Ctrl-C` while idle: exit
- Approval prompt: `a` once, `s` for the session, `d` decline, `x` cancel
- Agent question: number to choose an option, or type an answer and press `Enter`

Current boundary: Codex is the implemented provider. Claude Code support is represented by the provider interface but does not yet have a transport adapter.
