const API = "https://api.exa.ai";

export type SearchHit = { title: string; url: string; published: string; highlights: string[] };

export type Page = { url: string; title: string; text: string };

export type ExaError = "rate_limited" | "failed";

export type Exa<T> = { ok: true; value: T } | { ok: false; error: ExaError; detail: string };

export type Web = {
	search(query: string, count: number): Promise<Exa<SearchHit[]>>;
	contents(url: string): Promise<Exa<Page>>;
};

const text = (value: unknown): string => (typeof value === "string" ? value : "");

const records = (value: unknown): Record<string, unknown>[] =>
	Array.isArray(value) ? value.filter((item) => typeof item === "object" && item !== null) : [];

const fields = (value: unknown): Record<string, unknown> =>
	typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : {};

export function exaClient(env: Pick<Env, "EXA_API_KEY">): Web {
	async function post(path: string, body: unknown): Promise<Exa<unknown>> {
		const response = await fetch(`${API}${path}`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "x-api-key": env.EXA_API_KEY },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(30_000),
		}).catch((error: unknown) => (error instanceof Error ? error.name : "network error"));
		if (typeof response === "string") return { ok: false, error: "failed", detail: response };
		if (response.status === 429) return { ok: false, error: "rate_limited", detail: "HTTP 429" };
		if (!response.ok) return { ok: false, error: "failed", detail: `HTTP ${response.status}` };
		const value: unknown = await response.json().catch(() => undefined);
		if (value === undefined) return { ok: false, error: "failed", detail: "response is not JSON" };
		return { ok: true, value };
	}

	return {
		async search(query, count) {
			const response = await post("/search", {
				query,
				type: "auto",
				numResults: count,
				contents: { highlights: true },
			});
			if (!response.ok) return response;
			const hits = records(fields(response.value).results).map((item) => ({
				title: text(item.title),
				url: text(item.url),
				published: text(item.publishedDate),
				highlights: (Array.isArray(item.highlights) ? item.highlights : []).map(text).filter(Boolean),
			}));
			return { ok: true, value: hits.filter((hit) => hit.url !== "") };
		},
		async contents(url) {
			const response = await post("/contents", { urls: [url], text: { maxCharacters: 12_000 } });
			if (!response.ok) return response;
			const [page] = records(fields(response.value).results);
			if (page === undefined) {
				const [status] = records(fields(response.value).statuses);
				const reason = text(fields(status?.error).tag) || "no content";
				return { ok: false, error: "failed", detail: reason };
			}
			return {
				ok: true,
				value: { url: text(page.url) || url, title: text(page.title), text: text(page.text) },
			};
		},
	};
}
