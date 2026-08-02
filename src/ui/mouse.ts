export interface MouseInput {
  action: "press" | "release" | "wheel";
  wheel: "up" | "down" | null;
  button: number;
  x: number;
  y: number;
}

export const parseMouseInput = (input: string): MouseInput | null => {
  const match = /^(?:\u001B)?\[<(\d+);(\d+);(\d+)([mM])$/u.exec(input);
  if (!match) return null;
  const button = Number(match[1]);
  const x = Number(match[2]);
  const y = Number(match[3]);
  if ((button & 64) !== 0) {
    return {
      action: "wheel",
      wheel: (button & 1) === 0 ? "up" : "down",
      button: button & 3,
      x,
      y,
    };
  }
  return {
    action: match[4] === "m" ? "release" : "press",
    wheel: null,
    button: button & 3,
    x,
    y,
  };
};
