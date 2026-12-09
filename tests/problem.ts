import { expect } from "vitest";

// The Problem body an error answers with; tests/problems.test.ts checks each title.
export const problem = (status: number, slug: string, detail: unknown) => ({
  type: `https://sudo.food/problems/${slug}`,
  title: expect.any(String),
  status,
  detail,
});
