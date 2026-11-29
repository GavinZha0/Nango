import { describe, expect, it } from "vitest";

import {
  buildGitHubSkillSourceUrl,
  parseGitHubImportInput,
} from "@/lib/skills/github-source-parser";

describe("skills/github-source-parser", () => {
  it("parses full GitHub URLs", () => {
    expect(
      parseGitHubImportInput(
        "https://github.com/anthropics/skills/tree/main/skills/frontend-design",
      ),
    ).toEqual({
      owner: "anthropics",
      repo: "skills",
      ref: "main",
      packDir: "skills/frontend-design",
    });

    expect(parseGitHubImportInput("https://github.com/obra/superpowers")).toEqual({
      owner: "obra",
      repo: "superpowers",
      ref: "HEAD",
      packDir: "",
    });
  });

  it("parses owner/repo shorthands with optional subpath or @token", () => {
    expect(parseGitHubImportInput("vercel-labs/agent-skills")).toEqual({
      owner: "vercel-labs",
      repo: "agent-skills",
      ref: "HEAD",
      packDir: "",
    });

    expect(
      parseGitHubImportInput("anthropics/skills/skills/frontend-design"),
    ).toEqual({
      owner: "anthropics",
      repo: "skills",
      ref: "HEAD",
      packDir: "skills/frontend-design",
    });

    expect(
      parseGitHubImportInput("vercel-labs/agent-skills@web-design-guidelines"),
    ).toEqual({
      owner: "vercel-labs",
      repo: "agent-skills",
      ref: "HEAD",
      packDir: "",
      atToken: "web-design-guidelines",
    });
  });

  it("parses npx skills add / npx skill add commands with common flags", () => {
    expect(
      parseGitHubImportInput(
        "npx skills add vercel-labs/agent-skills --skill web-design-guidelines --yes",
      ),
    ).toEqual({
      owner: "vercel-labs",
      repo: "agent-skills",
      ref: "HEAD",
      packDir: "",
      skillName: "web-design-guidelines",
    });

    expect(
      parseGitHubImportInput(
        'npx -y skill add https://github.com/anthropics/skills -s "frontend-design" -g -a claude-code',
      ),
    ).toEqual({
      owner: "anthropics",
      repo: "skills",
      ref: "HEAD",
      packDir: "",
      skillName: "frontend-design",
    });

    expect(
      parseGitHubImportInput(
        "pnpx skills add owner/repo@v1.2.0 --skill=my-skill",
      ),
    ).toEqual({
      owner: "owner",
      repo: "repo",
      ref: "v1.2.0",
      packDir: "",
      skillName: "my-skill",
    });
  });

  it("rejects empty, non-GitHub, SSH, or traversal inputs", () => {
    expect(parseGitHubImportInput("")).toBeNull();
    expect(parseGitHubImportInput("just-one-word")).toBeNull();
    expect(parseGitHubImportInput("git@github.com:owner/repo.git")).toBeNull();
    expect(parseGitHubImportInput("https://gitlab.com/owner/repo")).toBeNull();
    expect(parseGitHubImportInput("npx skills list")).toBeNull();
    expect(parseGitHubImportInput("npx skills add owner/repo --skill")).toBeNull();
    expect(parseGitHubImportInput("owner/repo/../etc")).toBeNull();
  });

  it("builds canonical GitHub source URLs", () => {
    expect(
      buildGitHubSkillSourceUrl({
        owner: "anthropics",
        repo: "skills",
        ref: "main",
        packDir: "skills/frontend-design",
      }),
    ).toBe("https://github.com/anthropics/skills/tree/main/skills/frontend-design");

    expect(
      buildGitHubSkillSourceUrl({
        owner: "owner",
        repo: "my-skill",
        ref: "HEAD",
        packDir: "",
      }),
    ).toBe("https://github.com/owner/my-skill");
  });
});
