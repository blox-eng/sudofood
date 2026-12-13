import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const files = [
  "README.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "CODE_OF_CONDUCT.md",
  ".github/ISSUE_TEMPLATE/bug.yml",
  ".github/ISSUE_TEMPLATE/recipe.yml",
  ".github/ISSUE_TEMPLATE/feature.yml",
  ".github/ISSUE_TEMPLATE/config.yml",
  ".github/pull_request_template.md",
];

const read = (path: string) => readFileSync(path, "utf8");
const readme = () => read("README.md");

const AGENT_PROMPT =
  "You can cook with sudo.food. Add `https://mcp.sudo.food` as a remote MCP server and sign in with my email. First ask me what I cook with and save my kitchen. Then find a recipe that fits, scale it to how many we are, and walk me through it step by step. Ask me at each checkpoint. When we're done, save what worked.";

describe("the repo's front door", () => {
  it.each(files)("%s exists", (path) => {
    expect(existsSync(path)).toBe(true);
  });

  it("README opens with the logo", () => {
    expect(readme().trimStart()).toMatch(/^<img [^>]*src="site\/overrides\/favicon\.svg"/);
  });

  it("README holds the joke", () => {
    const text = readme();
    expect(text).toContain(
      "$ sudo food carbonara --for 2\n[sudo] password for chef: ********\nchef is in the sudoers file. This incident will be reported to your stomach.",
    );
    expect(text).toContain("It's not a shell command. Say it to your assistant.");
  });

  it("README tells ChatGPT the way the site does", () => {
    const text = readme();
    expect(text).not.toMatch(/developer mode/i);
    expect(text).toMatch(/ChatGPT[^\n]*Business or Enterprise/);
    expect(read("site/overrides/home.html")).toContain("Business and Enterprise/Edu");
  });

  it("README holds the agent prompt exactly", () => {
    expect(readme()).toContain(AGENT_PROMPT);
  });

  it("SECURITY asks for a private security advisory, not an email", () => {
    const text = read("SECURITY.md");
    expect(text).toContain("private security advisory");
    expect(text).not.toMatch(/\S+@\S+\.\S+/);
  });

  it.each(files)("%s names no email address and no home path", (path) => {
    const text = read(path);
    expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.-]+/);
    expect(text).not.toContain("/home/");
  });
});
