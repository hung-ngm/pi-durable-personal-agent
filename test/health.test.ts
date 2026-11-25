import { SELF } from "cloudflare:test";
import { expect, it } from "vitest";

it("answers /health", async () => {
	const response = await SELF.fetch("https://agent.test/health");
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ ok: true });
});
