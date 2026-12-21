export type SlashCommandName =
  | "help"
  | "new"
  | "sessions"
  | "close"
  | "status"
  | "usage"
  | "reasoning"
  | "permission"
  | "threads"
  | "git"
  | "diff"
  | "collapse"
  | "expand"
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
  {
    name: "new",
    aliases: ["session"],
    argument: "[codex|claude] [path]",
    description: "Start another agent session in this cockpit",
  },
  { name: "sessions", aliases: ["ls"], argument: "", description: "Switch between running sessions" },
  { name: "close", aliases: [], argument: "", description: "Close the current session" },
  {
    name: "status",
    aliases: [],
    argument: "",
    description: "Show session, model, effort, context, and sync status",
  },
  { name: "usage", aliases: [], argument: "", description: "Refresh and show account usage" },
  {
    name: "reasoning",
    aliases: ["effort"],
    argument: "[level]",
    description: "Choose the reasoning effort for the next turn",
  },
  {
    name: "permission",
    aliases: ["perm"],
    argument: "[mode]",
    description: "Set the Claude Code permission mode for this session",
  },
  { name: "threads", aliases: [], argument: "", description: "Browse and resume past threads" },
  { name: "git", aliases: [], argument: "", description: "Focus the Git workspace panel" },
  { name: "diff", aliases: [], argument: "", description: "Open the selected changed file" },
  { name: "collapse", aliases: [], argument: "", description: "Fold every transcript node" },
  { name: "expand", aliases: [], argument: "", description: "Unfold every transcript node" },
  { name: "sync", aliases: [], argument: "", description: "Refresh thread, model, effort, and usage" },
  { name: "quit", aliases: ["exit"], argument: "", description: "Close Agent Cockpit" },
];

export const slashSuggestions = (input: string): SlashCommand[] => {
  if (!input.startsWith("/")) return [];
  const query = input.slice(1).trimStart().split(/\s/u, 1)[0]?.toLowerCase() ?? "";
  return SLASH_COMMANDS.filter(
    (command) =>
      command.name.startsWith(query) || command.aliases.some((alias) => alias.startsWith(query)),
  );
};

export const parseSlashCommand = (input: string): ParsedSlashCommand | null => {
  if (!input.startsWith("/")) return null;
  const [rawName = "", ...rest] = input.slice(1).trim().split(/\s+/u);
  const command = SLASH_COMMANDS.find(
    (entry) =>
      entry.name === rawName.toLowerCase() || entry.aliases.includes(rawName.toLowerCase()),
  );
  return command ? { name: command.name, argument: rest.join(" ").trim() } : null;
};

export const slashCompletion = (command: SlashCommand): string =>
  `/${command.name}${command.argument ? " " : ""}`;
