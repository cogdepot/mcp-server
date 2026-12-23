import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// @ts-expect-error - a .mjs script outside rootDir, with no types. Tests are
// excluded from tsconfig, so this import is resolved by vitest and never by tsc.
import * as changelog from "../scripts/changelog.mjs";

/**
 * Reading CHANGELOG.md for the release verbs: which section is a version's, and
 * whether it carries a "Release order" heading. The two things that go wrong with
 * a hand-rolled reader are matching a version by prefix (0.1.0 for 0.11.0) and
 * reading a heading out of a code block that quotes another changelog, so both are
 * pinned.
 */

interface Heading {
  level: number;
  title: string;
  line: number;
}
interface Section {
  level: number;
  title: string;
  headings: Heading[];
}

const { findVersionSection, headingsOf, releaseOrderHeading } = changelog as {
  findVersionSection: (markdown: string, version: string) => Section | undefined;
  headingsOf: (markdown: string) => Heading[];
  releaseOrderHeading: (section: Section | undefined) => string | undefined;
};

describe("the headings of a changelog", () => {
  it("are the ATX headings, with their level, title and line", () => {
    const text = "# Changelog\n\nintro\n\n## 0.11.0 - 2026-12-20\n\n### Added\n- x\n";

    expect(headingsOf(text)).toEqual([
      { level: 1, title: "Changelog", line: 0 },
      { level: 2, title: "0.11.0 - 2026-12-20", line: 4 },
      { level: 3, title: "Added", line: 6 },
    ]);
  });

  it("read the same with Windows line endings", () => {
    expect(headingsOf("## 1.0.0\r\n\r\n### Added\r\n").map((heading) => heading.title)).toEqual(["1.0.0", "Added"]);
  });

  it("drop a closing run of hashes, and need a space after the hashes", () => {
    expect(headingsOf("## 1.0.0 ##\n#hashtag\n####### seven\n").map((heading) => heading.title)).toEqual(["1.0.0"]);
  });

  it("ignore a line indented four spaces, which is code, and allow three", () => {
    expect(headingsOf("    ## code\n   ## heading\n").map((heading) => heading.title)).toEqual(["heading"]);
  });

  it.each([
    ["backtick", "```\n## 9.9.9 - inside\n```\n"],
    ["tilde", "~~~\n## 9.9.9 - inside\n~~~\n"],
    ["backtick with an info string", "```markdown\n## 9.9.9 - inside\n```\n"],
    ["a longer fence", "````\n```\n## 9.9.9 - inside\n```\n````\n"],
    ["indented by up to three spaces", "   ```\n## 9.9.9 - inside\n   ```\n"],
  ])("never count a line inside a %s fence", (_name, fenced) => {
    expect(headingsOf(`## 1.0.0\n${fenced}### After\n`).map((heading) => heading.title)).toEqual(["1.0.0", "After"]);
  });

  it("treat everything after a fence that is never closed as code", () => {
    expect(headingsOf("## 1.0.0\n```\n## 9.9.9\n### Release order\n").map((heading) => heading.title)).toEqual(["1.0.0"]);
  });

  it("are not closed by a fence of the other kind, a shorter one, or one with text after it", () => {
    const text = "```\n~~~\n## still inside\n``\n``` text\n## also inside\n```\n## outside\n";

    expect(headingsOf(text).map((heading) => heading.title)).toEqual(["outside"]);
  });

  it("are not hidden by code inside a sentence at the start of a line, which opens no fence", () => {
    const text = "## 1.0.0\n```npm run bot``` now promotes.\n\n### Release order\n";

    expect(headingsOf(text).map((heading) => heading.title)).toEqual(["1.0.0", "Release order"]);
  });

  it("still treat a tilde fence with a backtick after it as a fence", () => {
    const text = "## 1.0.0\n~~~ `x`\n## 9.9.9 - inside\n~~~\n### After\n";

    expect(headingsOf(text).map((heading) => heading.title)).toEqual(["1.0.0", "After"]);
  });

  it("read a lone carriage return as a line break", () => {
    expect(headingsOf("## 1.0.0\r### Added\r").map((heading) => heading.title)).toEqual(["1.0.0", "Added"]);
  });

  it("are read in time in proportion to a line's length, however many blanks it holds", () => {
    const lines = [`#${" ".repeat(20_000)}\u2028`, `# a${" ".repeat(200_000)}b`, `## x${" \t".repeat(20_000)}#####y`];
    const started = performance.now();

    const headings = headingsOf(lines.join("\n"));

    expect(performance.now() - started).toBeLessThan(1_000);
    expect(headings.map((heading) => [heading.level, heading.title.length])).toEqual([
      [1, 0],
      [1, 200_002],
      [2, 40_007],
    ]);
  });
});

describe("the section for a version", () => {
  const text = [
    "# Changelog",
    "",
    "## Unreleased",
    "",
    "### Release order",
    "",
    "Do this first.",
    "",
    "## 0.11.0 - 2026-12-20",
    "",
    "### Added",
    "",
    "#### Details",
    "",
    "### Changed",
    "",
    "## 0.10.0 - 2026-12-13",
    "",
    "### Added",
    "",
    "## 0.1.0 - 2026-01-01",
    "",
    "### Added",
    "",
  ].join("\n");

  it("is found by its exact version, with the headings inside it", () => {
    const section = findVersionSection(text, "0.11.0");

    expect(section?.level).toBe(2);
    expect(section?.title).toBe("0.11.0 - 2026-12-20");
    expect(section?.headings.map((heading) => heading.title)).toEqual(["Added", "Details", "Changed"]);
  });

  it("is never found by a prefix or a suffix of the version", () => {
    expect(findVersionSection(text, "0.1.0")?.title).toBe("0.1.0 - 2026-01-01");
    expect(findVersionSection("## 0.11.0 - x\n", "0.1.0")).toBeUndefined();
    expect(findVersionSection("## 0.11.0 - x\n", "0.11")).toBeUndefined();
    expect(findVersionSection("## 0.11.0 - x\n", "1.0.11.0")).toBeUndefined();
    expect(findVersionSection("## 0.11.01 - x\n", "0.11.0")).toBeUndefined();
    expect(findVersionSection("## 0.11.0-rc.1 - x\n", "0.11.0")).toBeUndefined();
    expect(findVersionSection("## v0.11.0 - x\n", "0.11.0")).toBeUndefined();
  });

  it("is found as a bare version, or in brackets", () => {
    expect(findVersionSection("## 1.2.3\n", "1.2.3")?.title).toBe("1.2.3");
    expect(findVersionSection("## [1.2.3] - 2026-01-01\n", "1.2.3")?.title).toBe("[1.2.3] - 2026-01-01");
  });

  it("is not found when only the version's text is there, as prose or in a code block", () => {
    expect(findVersionSection("Released 0.11.0 today.\n", "0.11.0")).toBeUndefined();
    expect(findVersionSection("```\n## 0.11.0 - quoted\n```\n", "0.11.0")).toBeUndefined();
    expect(findVersionSection("## Unreleased\n", "0.11.0")).toBeUndefined();
    expect(findVersionSection("", "0.11.0")).toBeUndefined();
  });

  it("ends at the next heading of its own level or higher, and not at a deeper one", () => {
    expect(findVersionSection("## 1.0.0\n### A\n#### B\n# Top\n### After\n", "1.0.0")?.headings.map((heading) => heading.title)).toEqual([
      "A",
      "B",
    ]);
  });

  it.each(["# 0.12.0", "### 0.12.0", "#### 0.12.0", "##### 0.12.0", "###### 0.12.0"])(
    "is only a level 2 heading: %s does not stand in for it",
    (heading) => {
      expect(findVersionSection(`## 0.11.0 - x\n\n${heading} - quoted\n\n#### Release order\n`, "0.12.0")).toBeUndefined();
    },
  );

  it("is the real level 2 heading even when a deeper one for the same version comes first", () => {
    const text = [
      "## 0.11.0 - 2026-12-20",
      "",
      "### 0.12.0 - a note about the next release",
      "",
      "#### Release order",
      "",
      "## 0.12.0 - 2026-12-22",
      "",
      "### Added",
      "",
    ].join("\n");

    const section = findVersionSection(text, "0.12.0");

    expect(section?.title).toBe("0.12.0 - 2026-12-22");
    expect(section?.headings.map((heading) => heading.title)).toEqual(["Added"]);
    expect(releaseOrderHeading(section)).toBeUndefined();
  });

  it("is the first one when the version is there twice", () => {
    const twice = "## 1.0.0 - first\n### One\n## 1.0.0 - second\n### Two\n";

    expect(findVersionSection(twice, "1.0.0")?.headings.map((heading) => heading.title)).toEqual(["One"]);
  });
});

describe("a Release order heading", () => {
  const sectionWith = (heading: string) => findVersionSection(`## 1.0.0 - x\n\n${heading}\n\ntext\n`, "1.0.0");

  it.each(["### Release order", "#### Release order", "##### Release order", "### RELEASE ORDER", "### release order", "### Release order: first the API", "### **Release order**"])(
    "is found as %s",
    (heading) => {
      expect(releaseOrderHeading(sectionWith(heading))?.toLowerCase().replace(/[*:]/g, "")).toContain("release order");
    },
  );

  it.each(["### Release orders", "### Releasing", "### Order of release", "### Added", "plain text: Release order"])(
    "is not found as %s",
    (heading) => {
      expect(releaseOrderHeading(sectionWith(heading))).toBeUndefined();
    },
  );

  it("is not found at the version's own level or above, which would be another section", () => {
    expect(releaseOrderHeading(findVersionSection("## 1.0.0\n\n## Release order\n", "1.0.0"))).toBeUndefined();
  });

  it("is not found in another version's section, such as the unreleased one", () => {
    const text = "## Unreleased\n\n### Release order\n\n## 1.0.0 - x\n\n### Added\n";

    expect(releaseOrderHeading(findVersionSection(text, "1.0.0"))).toBeUndefined();
  });

  it("is not found in a code block", () => {
    expect(releaseOrderHeading(sectionWith("```\n### Release order\n```"))).toBeUndefined();
  });

  it("is not there when there is no section", () => {
    expect(releaseOrderHeading(undefined)).toBeUndefined();
  });

  it("is returned as the heading's title", () => {
    expect(releaseOrderHeading(sectionWith("### Release order"))).toBe("Release order");
  });
});

describe("this repository's changelog", () => {
  const real = readFileSync(join(fileURLToPath(new URL("..", import.meta.url)), "CHANGELOG.md"), "utf8");

  it("has a section for a released version, found exactly", () => {
    expect(findVersionSection(real, "0.11.0")?.title.startsWith("0.11.0")).toBe(true);
    expect(findVersionSection(real, "99.99.99")).toBeUndefined();
  });

  it("does not hand the unreleased section's Release order heading to a released version", () => {
    expect(releaseOrderHeading(findVersionSection(real, "0.11.0"))).toBeUndefined();
  });
});
