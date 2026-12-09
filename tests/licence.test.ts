import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { openApiInfo } from "../src/api/app.ts";

const read = (path: string) => readFileSync(path, "utf8");

const odbl = "https://opendatacommons.org/licenses/odbl/1-0/";
const dbcl = "https://opendatacommons.org/licenses/dbcl/1-0/";
const ccBySa = "https://creativecommons.org/licenses/by-sa/4.0/";

describe("the data licence", () => {
  it.each(["LICENSE-DATA", "library/LICENSE"])("%s names the ODbL for the database, the DbCL for its contents and CC BY-SA 4.0 for photos", (path) => {
    const text = read(path);
    for (const words of ["Open Database License (ODbL) v1.0", odbl, "Database Contents License (DbCL) v1.0", dbcl, "CC BY-SA 4.0", ccBySa]) {
      expect(text).toContain(words);
    }
    expect(text).not.toContain("Attribution-ShareAlike 4.0 International\n\n=====");
  });

  it("is named in the README beside the code's licence", () => {
    const licences = read("README.md").split("## Licences")[1]!;
    expect(licences).toContain("Code: MIT (`LICENSE`).");
    expect(licences).toContain("ODbL 1.0");
    expect(licences).toContain("DbCL 1.0");
    expect(licences).toContain("`LICENSE-DATA`");
    expect(licences).not.toContain("Recipes: CC BY-SA 4.0");
  });

  it("is in the OpenAPI info as x-data-license", () => {
    expect(openApiInfo).toMatchObject({
      "x-data-license": {
        database: { name: "ODbL-1.0", url: odbl },
        contents: { name: "DbCL-1.0", url: dbcl },
        photos: { name: "CC-BY-SA-4.0", url: ccBySa },
      },
    });
  });

  it("is in the site's footer, which links /docs/data", () => {
    const footer = read("site/overrides/main.html").split("{% block footer %}")[1]!;
    expect(footer).toContain("data ODbL / DbCL");
    expect(footer).toContain("photos CC BY-SA 4.0");
    expect(footer).toContain(`href="/docs/data/"`);
    expect(footer).not.toContain("recipes CC BY-SA");
  });
});
