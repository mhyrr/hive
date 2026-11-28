import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { MANIFEST_PATH, renderManifest, TEMPLATES_ROOT, templateKeysOnDisk } from "../../scripts/gen-templates";
import {
  findMissingTemplates,
  listTemplateDirs,
  listTemplates,
  MissingTemplateError,
  readTemplate,
} from "../lib/templates";

describe("template manifest", () => {
  test("the committed manifest matches templates/ (run: bun run scripts/gen-templates.ts)", () => {
    expect(readFileSync(MANIFEST_PATH, "utf-8")).toBe(renderManifest());
  });

  test("every template reads back as the file on disk", () => {
    const keys = templateKeysOnDisk();
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      expect(readTemplate(key)).toBe(readFileSync(join(TEMPLATES_ROOT, key), "utf-8"));
    }
  });

  test("lists a directory recursively and names its subdirectories", () => {
    expect(listTemplates("skills")).toContain("context-audit/references/patterns.md");
    expect(listTemplates("stacks/typescript")).toContain(".vendored-commit");
    expect(listTemplateDirs("stacks")).toEqual(["elixir", "typescript"]);
  });

  test("a lookup that finds nothing throws and names what is missing", () => {
    expect(() => readTemplate("NOPE.md")).toThrow(MissingTemplateError);
    expect(() => readTemplate("NOPE.md")).toThrow("Missing template: templates/NOPE.md is not in this build");
    // Inherited object keys are not templates.
    expect(() => readTemplate("toString")).toThrow(MissingTemplateError);
    expect(() => listTemplates("nope")).toThrow("the directory templates/nope/");
    // A prefix of a directory name is not that directory.
    expect(() => listTemplates("script")).toThrow(MissingTemplateError);
    expect(() => listTemplateDirs("scripts")).toThrow("any directory in templates/scripts/");
  });

  test("the doctor check finds nothing missing, and reports each thing that is", () => {
    expect(findMissingTemplates()).toEqual([]);
    const missing = findMissingTemplates(["SOUL.md", "GONE.md"], ["agents", "gone"]);
    expect(missing).toHaveLength(2);
    expect(missing[0]).toContain("templates/GONE.md");
    expect(missing[1]).toContain("templates/gone/");
  });
});
