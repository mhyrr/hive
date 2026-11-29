/**
 * Every file in templates/, built into the program and keyed by its path
 * relative to templates/ (TK-118). Runtime code reads templates only through
 * this module. A compiled binary cannot read templates/ from disk:
 * `import.meta.dir` is `/$bunfs/root` there.
 *
 * The contents come from a generated file of text imports, not from
 * `Bun.embeddedFiles`. That list is empty under `bun run`, and in a compiled
 * binary it holds hashed base names unless the build command lists every
 * template and sets an asset naming rule. Text imports return the same bytes
 * both ways and leave the build command unchanged.
 *
 * A lookup that finds nothing throws. An empty answer would let `hive init`
 * report success and install nothing.
 */
import { TEMPLATE_CONTENTS } from "./templates.generated";

/** Templates that the code asks for by name. */
export const REQUIRED_TEMPLATES = [
  "AGENTS.md",
  "IDENTITY.md",
  "SELF.md",
  "SOUL.md",
  "TRUST.md",
  "config.md",
  "hooks/load-identity.sh",
  "launchd/com.hive.dashboard.plist",
  "launchd/com.hive.nightly.plist",
  "launchd/com.hive.sync.plist",
  "launchd/com.hive.taste-review.plist",
  "personas/dry.md",
];

/** Template directories that the code installs whole. */
export const REQUIRED_TEMPLATE_DIRS = ["agents", "launchd", "scripts", "skills", "stacks"];

export class MissingTemplateError extends Error {
  constructor(what: string) {
    super(
      `Missing template: ${what} is not in this build of HIVE. ` +
        "In the hive repo, run `bun run scripts/gen-templates.ts`, then rebuild and reinstall.",
    );
    this.name = "MissingTemplateError";
  }
}

export function readTemplate(key: string): string {
  if (!Object.hasOwn(TEMPLATE_CONTENTS, key)) {
    throw new MissingTemplateError(`templates/${key}`);
  }
  return TEMPLATE_CONTENTS[key]!;
}

/** Every file under a template directory, as sorted paths relative to it. */
export function listTemplates(dir: string): string[] {
  const prefix = `${dir}/`;
  const found = Object.keys(TEMPLATE_CONTENTS)
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length))
    .sort();
  if (found.length === 0) throw new MissingTemplateError(`the directory templates/${dir}/`);
  return found;
}

/** The immediate subdirectories of a template directory. */
export function listTemplateDirs(dir: string): string[] {
  const names = listTemplates(dir)
    .filter((path) => path.includes("/"))
    .map((path) => path.slice(0, path.indexOf("/")));
  if (names.length === 0) throw new MissingTemplateError(`any directory in templates/${dir}/`);
  return [...new Set(names)];
}

/** One message for each required template or directory this build lacks. */
export function findMissingTemplates(
  files: string[] = REQUIRED_TEMPLATES,
  dirs: string[] = REQUIRED_TEMPLATE_DIRS,
): string[] {
  const missing: string[] = [];
  const attempt = (lookup: () => unknown): void => {
    try {
      lookup();
    } catch (err) {
      if (!(err instanceof MissingTemplateError)) throw err;
      missing.push(err.message);
    }
  };
  for (const key of files) attempt(() => readTemplate(key));
  for (const dir of dirs) attempt(() => listTemplates(dir));
  return missing;
}
