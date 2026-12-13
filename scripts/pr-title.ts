// A pull request's title becomes the squash commit that semantic-release reads, so it must be a Conventional Commit.

const types = ["feat", "fix", "docs", "test", "chore", "ci", "refactor", "perf", "build", "revert"];

export function conventionalTitle(title: string): string | undefined {
  if (/[\r\n]/.test(title.trim())) return "The title must be one line.";
  const [, type = "", , , subject = ""] = /^([a-z]+)(\([^()\s]+\))?(!)?:(.*)$/.exec(title) ?? [];
  if (!type) return `The title must start with a type, like "fix: a short subject". Types: ${types.join(", ")}.`;
  if (!types.includes(type)) return `"${type}" is not a type. Types: ${types.join(", ")}.`;
  if (!subject.trim()) return "The title needs a subject after the colon.";
  return undefined;
}

if (import.meta.main) {
  const problem = conventionalTitle(process.env.PR_TITLE ?? "");
  if (problem) {
    console.error(problem);
    process.exit(1);
  }
  console.log("The title is a Conventional Commit.");
}
