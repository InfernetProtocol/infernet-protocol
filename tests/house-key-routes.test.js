import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const app = fileURLToPath(new URL("../apps/web/app", import.meta.url));
const routes = readdirSync(app, { recursive: true })
  .map(String)
  .filter((f) => /(^|\/)route\.js$/.test(f))
  .map((f) => [f, readFileSync(join(app, f), "utf8")])
  .filter(([, src]) => src.includes("authorizeInteractive({"));

// Our own sites call in on an ik_ key and run free. A route that does not say
// so bills them to the account owner's own top-up (images did until 12-30).
describe("every billed route tells billing about an API key caller", () => {
  it("finds the routes", () => expect(routes.length).toBeGreaterThanOrEqual(7));
  it.each(routes)("%s", (_file, src) => {
    for (const call of src.match(/authorizeInteractive\(\{[^}]*\}\)/g)) expect(call).toContain("apiKey: payer.apiKey");
  });
});
