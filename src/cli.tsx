#!/usr/bin/env node

import { resolve } from "node:path";

import { render } from "ink";
import React from "react";

import type { CodexTransportMode } from "./protocol/codex-process.js";
import { SessionManager, type SessionSpec } from "./session/manager.js";
import type { AgentKind } from "./state/model.js";
import { App } from "./ui/App.js";

interface CliOptions {
  sessions: SessionSpec[];
  alternateScreen: boolean;
}

const parseAgent = (value: string): AgentKind => {
  if (value === "codex" || value === "claude") return value;
  throw new Error(`Unknown agent: ${value} (expected "codex" or "claude")`);
};

const parseArgs = (args: string[]): CliOptions => {
  let cwd = process.cwd();
  let agent: AgentKind = "codex";
  let model: string | undefined;
  let effort: string | undefined;
  let permissionMode: string | undefined;
  let transportMode: CodexTransportMode = "auto";
  let alternateScreen = true;
  const extra: Array<{ agent: AgentKind; cwd?: string }> = [];

  const value = (index: number, flag: string): string => {
    const next = args[index];
    if (!next) throw new Error(`${flag} requires a value`);
    return next;
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (arg === "--cwd" || arg === "-C") cwd = resolve(value((index += 1), arg));
    else if (arg === "--agent" || arg === "-a") agent = parseAgent(value((index += 1), arg));
    else if (arg === "--model" || arg === "-m") model = value((index += 1), arg);
    else if (arg === "--effort" || arg === "-e") effort = value((index += 1), arg);
    else if (arg === "--permission-mode") permissionMode = value((index += 1), arg);
    else if (arg === "--with") {
      const [name = "", path] = value((index += 1), arg).split(":");
      extra.push({ agent: parseAgent(name), ...(path ? { cwd: resolve(path) } : {}) });
    } else if (arg === "--shared") transportMode = "shared";
    else if (arg === "--private") transportMode = "private";
    else if (arg === "--no-alt-screen") alternateScreen = false;
    else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else throw new Error(`Unknown argument: ${arg}`);
  }

  const first: SessionSpec = {
    agent,
    cwd,
    transportMode,
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
    ...(permissionMode === undefined ? {} : { permissionMode }),
  };
  return {
    alternateScreen,
    sessions: [
      first,
      ...extra.map((entry) => ({ agent: entry.agent, cwd: entry.cwd ?? cwd, transportMode })),
    ],
  };
};

const printHelp = () => {
  const lines = [
    "Agent Cockpit — one terminal, many coding agents",
    "",
    "Usage: agent-cockpit [options]",
    "",
    "  -C, --cwd <path>          Workspace for the first session (default: cwd)",
    "  -a, --agent <name>        codex (default) or claude",
    "  -m, --model <model>       Override the configured model",
    "  -e, --effort <level>      Reasoning effort for the first session",
    "      --permission-mode <m> Claude Code permission mode",
    "      --with <agent[:path]> Open another session too (repeatable)",
    "      --shared              Require the shared Codex App Server daemon",
    "      --private             Start a private Codex App Server process",
    "      --no-alt-screen       Render into normal terminal scrollback",
    "  -h, --help                Show this help",
    "",
    "In the cockpit: Ctrl-N new session · Ctrl-O next · Alt-1…9 jump · /new claude .",
    "",
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
};

const main = async () => {
  const options = parseArgs(process.argv.slice(2));
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Agent Cockpit needs an interactive terminal");
  }

  const manager = new SessionManager();
  for (const spec of options.sessions) manager.create(spec);

  let restored = false;
  const restoreTerminal = () => {
    if (restored || !options.alternateScreen) return;
    restored = true;
    process.stdout.write("\u001B[?1049l");
  };
  if (options.alternateScreen) process.stdout.write("\u001B[?1049h\u001B[2J\u001B[H");
  process.once("exit", restoreTerminal);

  const instance = render(<App manager={manager} />, {
    exitOnCtrlC: false,
    patchConsole: false,
  });
  await instance.waitUntilExit();
  manager.closeAll();
  restoreTerminal();
};

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
