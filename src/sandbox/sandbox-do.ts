import { DurableObject } from "cloudflare:workers";

export type ExecResult = { exitCode: number; stdout: string; stderr: string };

export class Sandbox extends DurableObject<Env> {
	private get container(): Container {
		const container = this.ctx.container;
		if (!container) throw new Error("Sandbox has no container configured");
		return container;
	}

	async exec(argv: string[]): Promise<ExecResult> {
		const container = this.container;
		if (!container.running) {
			const image = container.images.sandbox;
			if (!image) throw new Error("Sandbox image is missing from wrangler.jsonc");
			container.start({ image, enableInternet: false });
		}
		const output = await (await container.exec(argv)).output();
		const decoder = new TextDecoder();
		return {
			exitCode: output.exitCode,
			stdout: decoder.decode(output.stdout),
			stderr: decoder.decode(output.stderr),
		};
	}
}
