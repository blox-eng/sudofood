import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { agentPrompt } from "../src/web/agent-prompt.ts";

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

const AGENT_PROMPT = agentPrompt("https://mcp.sudo.food");

describe("the repo's front door", () => {
  it.each(files)("%s exists", (path) => {
    expect(existsSync(path)).toBe(true);
  });

  it("README opens with the logo", () => {
    expect(readme().trimStart()).toMatch(/^<img [^>]*src="site\/overrides\/favicon\.svg"/);
  });

  it("README puts the headline in bold under the logo, before anything else", () => {
    const [logo, title, tagline] = readme().trimStart().split("\n").filter((line) => line.trim() !== "");
    expect(logo).toMatch(/^<img /);
    expect(title).toBe("# sudo.food");
    expect(tagline).toBe("**Give your agents root access to the kitchen.**");
  });

  it("README's pitch carries the intent line, and keeps the owner's lines", () => {
    const text = readme();
    expect(text).toContain(
      "You cook by feel. Your assistant writes it down, does the grams and swaps what you're out of. sudo.food keeps every version.",
    );
    expect(text).toContain("I love to cook. I hate maintaining recipes and their 1000 variations.");
    expect(text).toContain("No app. No subscription. No ads. No bullshit.");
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
