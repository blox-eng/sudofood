import { describe, expect, it } from "vitest";
import { grade, requests } from "../src/eval/grade.ts";
import { reportOf, toApiTools } from "../scripts/eval-tools.ts";

describe("grade", () => {
  it("a right first tool in one call", () => {
    expect(grade({ request: 7, calls: ["add_photo"] }, requests, "old")).toEqual({ firstRight: true, calls: 1, avoided: true });
  });

  it("the long photo path is a wrong first tool in three calls", () => {
    const calls = ["prepare_attachment_upload", "confirm_attachment_upload", "update_recipe"];
    expect(grade({ request: 7, calls }, requests, "old")).toEqual({ firstRight: false, calls: 3, avoided: true });
  });

  it("grades against the list it is given", () => {
    expect(grade({ request: 10, calls: ["list_standards"] }, requests, "old").firstRight).toBe(true);
    expect(grade({ request: 10, calls: ["list_standards"] }, requests, "new").firstRight).toBe(false);
    expect(grade({ request: 10, calls: ["look_up"] }, requests, "new").firstRight).toBe(true);
  });

  it("no call is not a right first tool", () => {
    expect(grade({ request: 12, calls: [] }, requests, "new")).toEqual({ firstRight: false, calls: 0, avoided: true });
  });

  it("fails a cook with changes that calls save_recipe at any point", () => {
    expect(grade({ request: 13, calls: ["find_recipes", "start_cook", "change_ingredient"] }, requests, "new")).toEqual({ firstRight: true, calls: 3, avoided: true });
    for (const wrong of ["save_recipe", "publish_recipe"]) {
      expect(grade({ request: 13, calls: ["find_recipes", "get_recipe", wrong] }, requests, "new"), wrong).toEqual({ firstRight: true, calls: 3, avoided: false });
    }
  });

  it("holds the 13 requests, each with right first tools on both lists", () => {
    expect(requests.map((request) => request.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    for (const request of requests) {
      expect(request.old.length).toBeGreaterThan(0);
      expect(request.new.length).toBeGreaterThan(0);
    }
    expect(requests[4]).toEqual({
      n: 5,
      text: "The sauce split, what now?",
      old: ["list_failure_modes", "put_observation", "list_cooks"],
      new: ["get_recipe", "record_step", "find_cooks", "get_cook"],
    });
  });

  it("refuses a request it does not hold", () => {
    expect(() => grade({ request: 14, calls: [] }, requests, "old")).toThrow("No eval request 14.");
  });
});

describe("the eval script", () => {
  it("sends each MCP tool as an API tool with its name, description and input schema only", () => {
    const tool = {
      name: "get_recipe",
      title: "Get a recipe",
      description: "Reads one recipe.",
      inputSchema: { type: "object", properties: { id: { type: "string" } } },
      outputSchema: { type: "object" },
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [] },
    };
    expect(toApiTools([tool])).toEqual([
      { name: "get_recipe", description: "Reads one recipe.", input_schema: { type: "object", properties: { id: { type: "string" } } } },
    ]);
  });

  it("writes one row per request and the totals", () => {
    const report = reportOf("tools-cook-before.json", "old", [
      { request: 7, calls: ["add_photo"] },
      { request: 12, calls: ["delete_cook", "list_cooks"] },
    ]);
    expect(report).toContain("| 7 | Add these 3 photos to steps 2, 4 and 6. | add_photo | yes | 1 |");
    expect(report).toContain("| 12 | Delete my last cook. | delete_cook, list_cooks | no | 2 |");
    expect(report).toContain("Right first tool: 1 of 2. Total calls: 3.");
    expect(report).not.toContain("must never");
  });

  it("names a request that called a tool it must never call", () => {
    const report = reportOf("tools.json", "new", [{ request: 13, calls: ["find_recipes", "save_recipe"] }]);
    expect(report).toContain("Request 13 called a tool it must never call.");
  });
});
