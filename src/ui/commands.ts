export type SlashCommandName =
  | "help"
  | "status"
  | "usage"
  | "reasoning"
  | "threads"
  | "git"
  | "diff"
  | "sync"
  | "quit";

export interface SlashCommand {
  name: SlashCommandName;
  aliases: string[];
  argument: string;
  description: string;
}

export interface ParsedSlashCommand {
  name: SlashCommandName;
  argument: string;
}

export const SLASH_COMMANDS: SlashCommand[] = [
  { name: "help", aliases: [], argument: "", description: "Show every cockpit slash command" },
  { name: "status", aliases: [], argument: "", description: "Show session, model, effort, context, and sync status" },
  { name: "usage", aliases: [], argument: "", description: "Refresh and show ChatGPT usage remaining" },
  { name: "reasoning", aliases: ["effort"], argument: "[level]", description: "Choose the reasoning effort for the next turn" },
  { name: "threads", aliases: [], argument: "", description: "Browse and resume native Codex threads" },
  { name: "git", aliases: [], argument: "", description: "Focus the Git workspace panel" },
  { name: "diff", aliases: [], argument: "", description: "Open the selected changed file" },
  { name: "sync", aliases: [], argument: "", description: "Refresh thread, model, effort, and usage state" },
  { name: "quit", aliases: ["exit"], argument: "", description: "Close Agent Cockpit" },
];

export const slashSuggestions = (input: string): SlashCommand[] => {
  if (!input.startsWith("/")) return [];
  const query = input.slice(1).trimStart().split(/\s/u, 1)[0]?.toLowerCase() ?? "";
  return SLASH_COMMANDS.filter(
    (command) => command.name.startsWith(query) || command.aliases.some((alias) => alias.startsWith(query)),
  );
};

export const parseSlashCommand = (input: string): ParsedSlashCommand | null => {
  if (!input.startsWith("/")) return null;
  const [rawName = "", ...rest] = input.slice(1).trim().split(/\s+/u);
  const command = SLASH_COMMANDS.find(
    (entry) => entry.name === rawName.toLowerCase() || entry.aliases.includes(rawName.toLowerCase()),
  );
  return command ? { name: command.name, argument: rest.join(" ").trim() } : null;
};

export const slashCompletion = (command: SlashCommand): string =>
  `/${command.name}${command.argument ? " " : ""}`;
