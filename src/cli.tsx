#!/usr/bin/env node

import { resolve } from "node:path";

import { render } from "ink";
import React from "react";

import { CodexProvider } from "./providers/codex.js";
import type { CodexTransportMode } from "./protocol/codex-process.js";
import { App } from "./ui/App.js";

interface CliOptions {
  cwd: string;
  model?: string;
  transportMode: CodexTransportMode;
  alternateScreen: boolean;
}

const parseArgs = (args: string[]): CliOptions => {
  let cwd = process.cwd();
  let model: string | undefined;
  let transportMode: CodexTransportMode = "auto";
  let alternateScreen = true;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--cwd" || arg === "-C") {
      const value = args[index + 1];
      if (!value) throw new Error(`${arg} requires a path`);
      cwd = resolve(value);
      index += 1;
    } else if (arg === "--model" || arg === "-m") {
      const value = args[index + 1];
      if (!value) throw new Error(`${arg} requires a model`);
      model = value;
      index += 1;
    } else if (arg === "--shared") {
      transportMode = "shared";
    } else if (arg === "--private") {
      transportMode = "private";
    } else if (arg === "--no-alt-screen") {
      alternateScreen = false;
    } else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return {
    cwd,
    transportMode,
    alternateScreen,
    ...(model === undefined ? {} : { model }),
  };
};

const printHelp = () => {
  process.stdout.write(`Agent Cockpit — interactive Codex TUI\n\n`);
  process.stdout.write(`Usage: agent-cockpit [options]\n\n`);
  process.stdout.write(`  -C, --cwd <path>       Workspace to open (default: current directory)\n`);
  process.stdout.write(`  -m, --model <model>    Override the configured model\n`);
  process.stdout.write(`      --shared           Require the shared App Server daemon\n`);
  process.stdout.write(`      --private          Start a private App Server process\n`);
  process.stdout.write(`      --no-alt-screen    Render into normal terminal scrollback\n`);
  process.stdout.write(`  -h, --help             Show this help\n`);
};

const main = async () => {
  const options = parseArgs(process.argv.slice(2));
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Agent Cockpit needs an interactive terminal");
  }
  const provider = new CodexProvider({
    cwd: options.cwd,
    transportMode: options.transportMode,
    ...(options.model === undefined ? {} : { model: options.model }),
  });

  let restored = false;
  const restoreTerminal = () => {
    if (restored || !options.alternateScreen) return;
    restored = true;
    process.stdout.write("\u001B[?1049l");
  };
  if (options.alternateScreen) process.stdout.write("\u001B[?1049h\u001B[2J\u001B[H");
  process.once("exit", restoreTerminal);

  const instance = render(<App provider={provider} cwd={options.cwd} />, {
    exitOnCtrlC: false,
    patchConsole: false,
  });
  await instance.waitUntilExit();
  restoreTerminal();
};

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
