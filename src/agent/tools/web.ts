import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { ExaError } from "../../integrations/exa";
import type { AgentDeps } from "../harness";
import { appTool } from "./manifest";
import { text } from "./result";
import { untrusted } from "./untrusted";

const FAILURE: Record<ExaError, string> = {
	rate_limited: "Exa is rate limiting web requests. Try again in a minute.",
	failed: "The web request failed",
};

const failure = (error: ExaError, detail: string) =>
	text(error === "failed" ? `${FAILURE.failed}: ${detail}.` : FAILURE[error], true);

export function webTools(deps: Pick<AgentDeps, "web">) {
	return [
		appTool({
			name: "web_search",
			modes: ["chat", "routine"],
			risk: "none",
			description:
				"Search the web. Returns the title, URL, publication date and highlighted passages of each result. Cite the URLs you use.",
			parameters: obj({
				query: str({ minLength: 1, maxLength: 1000 }),
				maxResults: opt(int({ minimum: 1, maximum: 10, description: "Default 5." })),
			}),
			replay: "safe",
			async execute({ query, maxResults }) {
				const found = await deps.web.search(query, maxResults ?? 5);
				if (!found.ok) return failure(found.error, found.detail);
				if (found.value.length === 0) return text("No results.");
				const listing = found.value
					.map((hit, index) =>
						[
							`${index + 1}. ${hit.title}`,
							hit.url,
							...(hit.published === "" ? [] : [`Published ${hit.published}`]),
							...hit.highlights,
						].join("\n"),
					)
					.join("\n\n");
				return text(untrusted("web search", listing));
			},
		}),
		appTool({
			name: "web_fetch",
			modes: ["chat", "routine"],
			risk: "audit",
			description:
				"Read the text of one https web page, cut to 12,000 characters. Each fetch is recorded in the audit log.",
			parameters: obj({ url: str({ minLength: 1, maxLength: 2000 }) }),
			async execute({ url }) {
				if (!URL.canParse(url) || new URL(url).protocol !== "https:")
					return text("web_fetch reads only https URLs.", true);
				const page = await deps.web.contents(url);
				if (!page.ok) return failure(page.error, page.detail);
				const title = page.value.title === "" ? "" : `${page.value.title}\n\n`;
				return text(untrusted(page.value.url, `${title}${page.value.text}`));
			},
		}),
	];
}
