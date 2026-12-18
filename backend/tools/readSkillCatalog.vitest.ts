import { describe, expect, it } from "vitest";

import {
  formatSkillCatalog,
  MAX_SKILL_CATALOG_CHARS,
  MAX_SKILL_CONTENT_CHARS,
  MAX_SKILL_DESCRIPTION_CHARS,
  readSkillTool,
  truncateSkillContent,
} from "@continuedev/shared/tools/definitions/readSkill";

describe("skill catalog context budget (issue #84)", () => {
  it("lists small catalogs unchanged", () => {
    const catalog = formatSkillCatalog([
      { name: "plan-eng-review", description: "Review a plan." },
    ]);
    expect(catalog).toContain("name: plan-eng-review");
    expect(catalog).toContain("description: Review a plan.");
    expect(catalog).not.toContain("omitted");
  });

  it("truncates long descriptions", () => {
    const catalog = formatSkillCatalog([
      { name: "big", description: "x".repeat(1000) },
    ]);
    const line = catalog.split("\n").find((l) => l.startsWith("description:"));
    expect(line!.length).toBeLessThanOrEqual(
      "description: ".length + MAX_SKILL_DESCRIPTION_CHARS,
    );
    expect(line).toContain("…");
  });

  it("caps total catalog size and reports omitted skills", () => {
    const skills = Array.from({ length: 100 }, (_, i) => ({
      name: `skill-${i}`,
      description: "d".repeat(190),
    }));
    const catalog = formatSkillCatalog(skills);
    expect(catalog.length).toBeLessThanOrEqual(MAX_SKILL_CATALOG_CHARS + 200);
    expect(catalog).toMatch(/\d+ more skill\(s\) omitted/);
    expect(catalog).toContain("name: skill-0");
  });

  it("tool description stays bounded with many skills", () => {
    const skills = Array.from({ length: 500 }, (_, i) => ({
      name: `skill-${i}`,
      description: "d".repeat(500),
    }));
    const tool = readSkillTool(skills);
    expect(tool.function.description!.length).toBeLessThan(
      MAX_SKILL_CATALOG_CHARS + 1000,
    );
  });

  it("truncates oversized skill content with a notice", () => {
    const small = "hello";
    expect(truncateSkillContent(small)).toBe(small);
    const big = truncateSkillContent("y".repeat(MAX_SKILL_CONTENT_CHARS + 1));
    expect(big).toContain("truncated");
    expect(big.length).toBeLessThan(MAX_SKILL_CONTENT_CHARS + 300);
  });
});
