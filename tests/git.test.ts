import { describe, expect, it } from "vitest";

import { parseGitStatus } from "../src/workspace/git.js";

describe("parseGitStatus", () => {
  it("extracts branch and preserves every changed path", () => {
    expect(
      parseGitStatus(
        [
          "## feature/tui...origin/feature/tui [ahead 2]",
          " M src/app.tsx",
          "A  src/new file.ts",
          "R  src/old.ts -> src/new.ts",
          "?? notes.md",
        ].join("\n"),
      ),
    ).toEqual({
      branch: "feature/tui",
      files: [
        { status: "M", path: "src/app.tsx" },
        { status: "A", path: "src/new file.ts" },
        { status: "R", path: "src/new.ts" },
        { status: "?", path: "notes.md" },
      ],
    });
  });

  it("fails closed to an empty snapshot outside a repository", () => {
    expect(parseGitStatus("")).toEqual({ branch: "", files: [] });
  });
});
