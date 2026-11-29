import { describe, expect, it } from "vitest";

import {
  buildGitHubSkillSourceUrl,
  buildGitHubTarballUrl,
  parseGitHubImportInput,
  parseGitHubSkillUrl,
} from "@/lib/skills/github-source";

describe("skills/github-source", () => {
  it("parses GitHub tree URLs and repository root URLs", () => {
    expect(
      parseGitHubSkillUrl(
        "https://github.com/anthropics/skills/tree/main/skills/frontend-design",
      ),
    ).toEqual({
      owner: "anthropics",
      repo: "skills",
      ref: "main",
      packDir: "skills/frontend-design",
    });

    expect(
      parseGitHubSkillUrl("https://github.com/owner/my-skill/tree/v1.2.0"),
    ).toEqual({
      owner: "owner",
      repo: "my-skill",
      ref: "v1.2.0",
      packDir: "",
    });

    expect(parseGitHubSkillUrl("https://github.com/owner/my-skill.git")).toEqual({
      owner: "owner",
      repo: "my-skill",
      ref: "HEAD",
      packDir: "",
    });

    expect(
      parseGitHubSkillUrl("https://github.com/a/b/blob/main/SKILL.md"),
    ).toEqual({
      owner: "a",
      repo: "b",
      ref: "main",
      packDir: "",
    });

    expect(
      parseGitHubSkillUrl(
        "https://github.com/anthropics/skills/blob/main/skills/frontend-design/SKILL.md",
      ),
    ).toEqual({
      owner: "anthropics",
      repo: "skills",
      ref: "main",
      packDir: "skills/frontend-design",
    });

    expect(
      buildGitHubTarballUrl({
        owner: "anthropics",
        repo: "skills",
        ref: "main",
        packDir: "skills/frontend-design",
      }),
    ).toBe("https://codeload.github.com/anthropics/skills/tar.gz/main");
  });

  it("rejects non-GitHub, non-HTTPS, non-SKILL.md blob, or traversal URLs", () => {
    expect(parseGitHubSkillUrl("")).toBeNull();
    expect(parseGitHubSkillUrl("http://github.com/a/b")).toBeNull();
    expect(parseGitHubSkillUrl("https://gitlab.com/a/b/tree/main/x")).toBeNull();
    expect(parseGitHubSkillUrl("https://github.com/a/b/blob/main/README.md")).toBeNull();
    expect(parseGitHubSkillUrl("https://github.com/a/b/tree/main/../etc")).toBeNull();
  });

  it("parses full GitHub URLs via parseGitHubImportInput", () => {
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
