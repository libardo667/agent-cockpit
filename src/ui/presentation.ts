export const workspaceName = (cwd: string): string =>
  cwd.replaceAll("\\", "/").split("/").filter(Boolean).at(-1) ?? cwd;

export const terminalTitle = (cwd: string, status: string): string => {
  const state =
    status === "running" || status === "inProgress"
      ? "● running"
      : status === "connecting"
        ? "◌ connecting"
        : status === "failed"
          ? "✗ failed"
          : "○ idle";
  return `${sanitizeTitle(workspaceName(cwd))} ${state} — Agent Cockpit`;
};

const sanitizeTitle = (value: string): string =>
  Array.from(value)
    .filter((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code >= 32 && code !== 127;
    })
    .join("")
    .replaceAll("\u001B", "")
    .replaceAll("\u0007", "");
