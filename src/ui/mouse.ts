export interface MouseInput {
  wheel: "up" | "down" | null;
}

export const parseMouseInput = (input: string): MouseInput | null => {
  const match = /^(?:\u001B)?\[<(\d+);\d+;\d+[mM]$/u.exec(input);
  if (!match) return null;
  const button = Number(match[1]);
  if ((button & 64) === 0) return { wheel: null };
  return { wheel: (button & 1) === 0 ? "up" : "down" };
};
