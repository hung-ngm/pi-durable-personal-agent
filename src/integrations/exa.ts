import { arr, compile, nullable, obj, opt, str, type Validator } from "@earendil-works/pi-schema";

const API = "https://api.exa.ai";

export type SearchHit = { title: string; url: string; published: string; highlights: string[] };

export type Page = { url: string; title: string; text: string };

export type ExaError = "rate_limited" | "failed";

export type Exa<T> = { ok: true; value: T } | { ok: false; error: ExaError; detail: string };

export type Web = {
	search(query: string, count: number): Promise<Exa<SearchHit[]>>;
	contents(url: string): Promise<Exa<Page>>;
};

const maybeText = opt(nullable(str()));

const SearchResponse = compile(
	obj(
		{
			results: opt(
				arr(
					obj(
						{
							title: maybeText,
							url: maybeText,
							publishedDate: maybeText,
							highlights: opt(nullable(arr(str()))),
						},
						{ open: true },
					),
				),
			),
		},
		{ open: true },
	),
);

const ContentsResponse = compile(
	obj(
		{
			results: opt(arr(obj({ url: maybeText, title: maybeText, text: maybeText }, { open: true }))),
			statuses: opt(
				arr(obj({ error: opt(nullable(obj({ tag: maybeText }, { open: true }))) }, { open: true })),
			),
		},
		{ open: true },
	),
);

export function exaClient(env: Pick<Env, "EXA_API_KEY">): Web {
	async function post<T>(path: string, body: unknown, response: Validator<T>): Promise<Exa<T>> {
		const reply = await fetch(`${API}${path}`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "x-api-key": env.EXA_API_KEY },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(30_000),
		}).catch((error: unknown) => (error instanceof Error ? error.name : "network error"));
		if (typeof reply === "string") return { ok: false, error: "failed", detail: reply };
		if (reply.status === 429) return { ok: false, error: "rate_limited", detail: "HTTP 429" };
		if (!reply.ok) return { ok: false, error: "failed", detail: `HTTP ${reply.status}` };
		const value: unknown = await reply.json().catch(() => undefined);
		if (value === undefined) return { ok: false, error: "failed", detail: "response is not JSON" };
		if (!response.check(value)) return { ok: false, error: "failed", detail: "unexpected response" };
		return { ok: true, value };
	}

	return {
		async search(query, count) {
			const response = await post(
				"/search",
				{ query, type: "auto", numResults: count, contents: { highlights: true } },
				SearchResponse,
			);
			if (!response.ok) return response;
			const hits = (response.value.results ?? []).map((item) => ({
				title: item.title ?? "",
				url: item.url ?? "",
				published: item.publishedDate ?? "",
				highlights: (item.highlights ?? []).filter((highlight) => highlight !== ""),
			}));
			return { ok: true, value: hits.filter((hit) => hit.url !== "") };
		},
		async contents(url) {
			const response = await post(
				"/contents",
				{ urls: [url], text: { maxCharacters: 12_000 } },
				ContentsResponse,
			);
			if (!response.ok) return response;
			const [page] = response.value.results ?? [];
			if (page === undefined) {
				const [status] = response.value.statuses ?? [];
				return { ok: false, error: "failed", detail: status?.error?.tag || "no content" };
			}
			return {
				ok: true,
				value: { url: page.url || url, title: page.title ?? "", text: page.text ?? "" },
			};
		},
	};
}
