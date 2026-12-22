import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";
import { local } from "./hosts.ts";

// A site page: no script error, nothing refused, failed or fetched from another origin. Checked once
// it loads, so a test that fails later names the request or error behind it; the caller can check again.
export async function open(page: Page, path = "/", site = local.site): Promise<string[]> {
  const problems: string[] = [];
  page.on("console", (message) => message.type() === "error" && problems.push(message.text()));
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("response", (response) => response.status() >= 400 && problems.push(`${response.status()} ${response.url()}`));
  page.on("requestfailed", (request) => problems.push(`${request.failure()?.errorText ?? "failed"} ${request.url()}`));
  page.on("request", (request) => !request.url().startsWith(`${site}/`) && !request.url().startsWith("data:") && problems.push(request.url()));
  await page.goto(path);
  expect(problems, `${path} loaded with problems`).toEqual([]);
  return problems;
}

export async function seriousIssues(page: Page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  return violations.filter((violation) => violation.impact === "serious" || violation.impact === "critical").map((v) => `${v.id}: ${v.nodes[0]?.html}`);
}
