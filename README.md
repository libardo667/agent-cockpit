# Agent Cockpit

Agent Cockpit brings Codex and Claude Code sessions into one terminal.<br>
For developers switching between agents, each approval stays with its own request.<br>
With Node 22.12+, try `npm ci && npm test -- tests/request-ownership.test.ts` without a provider account.

## Run the cockpit

```bash
npm ci
npm run build
npm link

agent-cockpit                            # Codex in the current directory
agent-cockpit -a claude -C ~/code/api    # Claude Code in another repo
agent-cockpit -a codex --with claude     # both, in one cockpit
```

## Where an approval goes

Press `Ctrl-P` to focus the displayed request before answering it.
Two independent Codex connections can both ask question 42. A reply belongs to
one session, thread and pending request. Switching away discards a partial
questionnaire. Finishing a turn retires its outstanding approvals. A failed
thread switch leaves the original request available. Requests without an
identifiable owner produce a warning and remain unanswered.

Run `npm test -- tests/request-ownership.test.ts` with Node 22.12 or newer after
`npm ci`. The tests render the terminal, send keystrokes and mouse input and
inspect replies on simulated transports. They need no account. Native permission
checks remain with the connected provider. The tests do not establish that a live
provider will deliver every notification in order.

## How it was built

I’m Levi Banks. I set the design and the rule that an approval must stay
with the request a person saw. Coding agents wrote most of the code. I used
Codex to integrate concurrent sessions and test request ownership.
Second opinions came from private agent sessions. The public
[ownership tests](tests/request-ownership.test.ts) exercise what happens
when requests overlap or a session changes while a decision is pending.

## Sessions

A session is one agent working in one directory. The cockpit runs as many as
you want at once; hidden sessions keep streaming while you work in another.

- `Ctrl-N` — new session (pick the agent, type the path)
- `Ctrl-O` — next session · `Alt-1` … `Alt-9` — jump directly · click a tab
- `/new claude /path/to/api` — start one without leaving the composer
- `/sessions` — switch, inspect, or close (`x`) from a list
- `/close` — close the current session

The tab bar shows each session's agent, workspace, and state: `●` running,
`○` idle, `✱` finished while you were looking elsewhere.

| | Codex | Claude Code |
| --- | --- | --- |
| Transport | App Server JSON-RPC (shared daemon or private process) | `claude --print --input-format stream-json` |
| Live streaming | message, reasoning, plan, and command output deltas | text and thinking deltas, tool calls, tool results |
| Resume | `/threads` lists native threads across workspaces | `/threads` lists local session files, replayed into the tree |
| Approvals | `Ctrl-P` then `a` once, `s` session, `d` decline, `x` cancel | permission modes (`/permission acceptEdits`) |
| Reasoning effort | `/reasoning` — applies to the next turn | `/reasoning` — resumes the session with the new level |
| Usage | rate-limit windows with percentages remaining | limit status, reset time, and cost per session |

Codex still gets remote continuity: with the shared daemon, phone-authored
prompts and missed notifications are reconciled into the transcript.

### On Claude Code approvals

Claude Code handles permission decisions in its process. Cockpit waits for a
matching acknowledgement before displaying a requested mode change. Rejection,
disconnect or a timeout leaves the last confirmed mode on screen. After a
timeout, check the provider before assuming the change took effect.

With Codex, an incoming request leaves the current controls active. For example,
`s` in the Git panel still stages a file. Press `Ctrl-P` to review the request,
then select an answer or press `Esc` to return.

## The transcript is a tree

Fold a task to hide its tool calls and output.

```
╭─ TURN 3 · COMPLETE · fix the flaky parser test ──────────────╮
│ ├─[−] ✓ YOU
│ │ fix the flaky parser test
│ ├─[−] ✓ THINKING
│ │ The failure only reproduces when the fixture is reused…
│ │ └─[−] ✓ $ npm test -- parser
│ │ │ └─[+] ✓ output
│ │ └─[−] ✓ agent Explore
│ │ │ └─[−] ✓ BRIEF
│ │ │ └─[−] ✓ $ rg "parseHeader"
│ │ │ │ └─[+] ✓ output
│ ├─[−] ✓ CLAUDE
│ │ The fixture was shared across cases; each now builds its own.
╰──────────────────────────────────────────────────────────────╯
```

The transcript groups calls and outputs under their parent tasks. Cockpit uses
provider identifiers such as Claude Code’s `parent_tool_use_id` where available
and infers some relationships from event order.

Folding a node folds its whole subtree. `Tab` / `Shift-Tab` walk the nodes,
`Space` toggles, clicking a header toggles, and `/collapse` and `/expand` do
the lot.

## Memory

Cockpit indexes nodes by ID and coalesces redraws. Long bodies retain a head
and tail with an elision notice. Under pressure it reclaims selected bodies,
starting with tool output. Message bodies, headers and indexes can continue to
grow. The character target is a memory management aid, not a process limit.

Rendering builds lines for the viewport. Layout still visits unfolded nodes
when the transcript changes. Thread reads run less frequently while idle and
can update sync status even when history is unchanged. Use `/status` to see
retained characters and node counts.

## Keys

| | |
| --- | --- |
| `Enter` | send a prompt, or steer the running turn |
| `/` | slash commands with autocomplete |
| `Esc` / `Ctrl-C` while working | interrupt the turn |
| `Ctrl-C` while idle | exit |
| `Ctrl-N` · `Ctrl-O` · `Alt-1…9` | new session · next session · jump |
| `Ctrl-T` | browse and resume past threads |
| `Ctrl-G` | focus the Git panel |
| `Tab` / `Shift-Tab` · `Space` | walk transcript nodes · fold |
| `↑` `↓` · `PgUp` `PgDn` · `Home` `End` | scroll · page · oldest / latest |
| mouse wheel · click | scroll · toggle a fold, pick a file, switch tabs |

Git panel: `s` stage/unstage, `a` stage all, `u` unstage all, `c` commit,
`Enter` open the full diff. Diff view: `←`/`→` choose pane, `Esc`/`q` close.

Commands: `/help` `/new` `/sessions` `/close` `/status` `/usage` `/reasoning`
`/permission` `/threads` `/git` `/diff` `/collapse` `/expand` `/sync` `/quit`.
The cockpit advertises only actions it can actually execute.

## Options

```
-C, --cwd <path>          Workspace for the first session (default: cwd)
-a, --agent <name>        codex (default) or claude
-m, --model <model>       Override the configured model
-e, --effort <level>      Reasoning effort for the first session
    --permission-mode <m> Claude Code permission mode
    --with <agent[:path]> Open another session too (repeatable)
    --shared              Require the shared Codex App Server daemon
    --private             Start a private Codex App Server process
    --no-alt-screen       Render into normal terminal scrollback
```

## Development

```bash
npm run check        # typecheck src
npm run check:tests  # typecheck the test suite too
npm test             # vitest
npm run dev          # run from source
```

Adding an agent means implementing `AgentProvider`: translate its protocol into
`NodeInput`s with real parent links and emit `ProviderEvent`s. Tree shape,
ordering, memory bounds, and rendering are decided once, not per agent.
