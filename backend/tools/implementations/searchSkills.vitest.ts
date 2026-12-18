import { describe, expect, it } from "vitest";

import { rankSkills } from "./searchSkills";

const skills = [
  {
    name: "typescript-debugging",
    description: "Debug TypeScript compiler and runtime failures.",
  },
  {
    name: "react-testing",
    description: "Write focused component and integration tests.",
  },
  {
    name: "database-migrations",
    description: "Plan and validate database schema migrations.",
  },
  {
    name: "repository-onboarding",
    description: "Understand repository structure and important entry points.",
  },
  {
    name: "security-review",
    description: "Review code for security and authorization defects.",
  },
  {
    name: "build-ci",
    description:
      "Diagnose build, formatting, and continuous integration failures.",
  },
];

describe("rankSkills", () => {
  it("ranks direct skill-name matches ahead of description-only matches", () => {
    const matches = rankSkills(skills, "typescript debugging");

    expect(matches[0].skill.name).toBe("typescript-debugging");
    expect(matches[0].reason).toContain("Skill name matches");
  });

  it("returns at most three matches by default", () => {
    expect(
      rankSkills(skills, "review testing debugging migration"),
    ).toHaveLength(3);
  });

  it("allows an explicit maximum of five matches", () => {
    expect(
      rankSkills(skills, "review testing debugging migration ci", 5),
    ).toHaveLength(5);
  });

  it("rejects limits outside the supported range", () => {
    expect(() => rankSkills(skills, "testing", 6)).toThrow(
      "Skill search limit must be an integer from 1 to 5",
    );
  });

  it("returns no matches for unrelated or empty queries", () => {
    expect(rankSkills(skills, "quantum entanglement")).toEqual([]);
    expect(rankSkills(skills, "   ")).toEqual([]);
  });

  it("uses a stable name tie-breaker", () => {
    const tied = [
      { name: "zeta", description: "Build and test code." },
      { name: "alpha", description: "Build and test code." },
    ];

    expect(
      rankSkills(tied, "build test").map((match) => match.skill.name),
    ).toEqual(["alpha", "zeta"]);
  });
});
