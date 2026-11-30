export type FakeCall = {
	url: URL;
	method: string;
	headers: Headers;
	text: string;
	json: unknown;
	redirect: string;
};

export function fakeHost(
	hostnames: string | string[],
	respond: (call: FakeCall) => Response | Promise<Response>,
) {
	const hosts = new Set([hostnames].flat());
	const calls: FakeCall[] = [];
	const previous = globalThis.fetch;
	globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (!hosts.has(url.hostname)) return previous(input, init);
		const text = await request.text();
		let json: unknown;
		try {
			json = JSON.parse(text);
		} catch {
			json = undefined;
		}
		const call = {
			url,
			method: request.method,
			headers: request.headers,
			text,
			json,
			redirect: request.redirect,
		};
		calls.push(call);
		return respond(call);
	};
	return {
		calls,
		restore: () => {
			globalThis.fetch = previous;
		},
	};
}
