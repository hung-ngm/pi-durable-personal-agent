import { SELF } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { applyImmutable } from "@earendil-works/chord/delta";
import {
	ConversationTranscript,
	type ConversationView,
	type EntryLoader,
	type EntryRecord,
	type LiveState,
	type TranscriptView,
} from "@earendil-works/pi-durable";
import { beforeAll } from "vitest";
import type { EntryPage, ServerFrame } from "../shared/contracts";

import { ORIGIN, type Session, signIn } from "./helpers";

export let session: Session;
beforeAll(async () => {
	session = await signIn();
});

export const context = BACKGROUND_CONTEXT;

export async function entries(query: string, cookie = session.cookie): Promise<Response> {
	return SELF.fetch(`https://agent.test/api/chat/entries?${query}`, { headers: { Cookie: cookie } });
}

const load: EntryLoader = async (query, limit) => {
	if (limit !== 50) throw new Error(`Page size ${limit}`);
	const params = new URLSearchParams({ order: query.order ?? "descending" });
	if (query.minEntryId !== undefined) params.set("min", String(query.minEntryId));
	params.set("max", String(query.maxEntryId));
	const response = await entries(params.toString());
	if (!response.ok) throw new Error(`Entries ${response.status}`);
	const page = (await response.json()) as EntryPage;
	return page.more ? { items: page.entries, next: {} } : { items: page.entries };
};

export async function allIds(): Promise<number[]> {
	const ids: number[] = [];
	let max = Number.MAX_SAFE_INTEGER;
	for (;;) {
		const page = (await (await entries(`order=descending&max=${max}`)).json()) as EntryPage;
		ids.unshift(...page.entries.map((entry) => entry.id).reverse());
		const oldest = page.entries.at(-1);
		if (!page.more || oldest === undefined) return ids;
		max = oldest.id - 1;
	}
}

function text(entry: EntryRecord): string {
	return (entry.model ?? [])
		.map((message) =>
			typeof message.content === "string"
				? message.content
				: message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""),
		)
		.join("");
}

export class Tab {
	raw: ConversationView | undefined;
	firstView: ConversationView | undefined;
	view: TranscriptView | undefined;
	readonly transcript = new ConversationTranscript(load);
	readonly #changed = new Set<() => void>();
	readonly socket: WebSocket;

	private constructor(socket: WebSocket) {
		this.socket = socket;
		socket.addEventListener("message", (event) => {
			const frame = JSON.parse(event.data as string) as ServerFrame;
			if (frame.type === "view") {
				this.firstView ??= frame.view;
				this.raw = frame.view;
			} else if (frame.type === "ops") this.raw = applyImmutable(this.raw, frame.ops);
			else return;
			if (this.raw !== undefined) this.view = this.transcript.merge(this.raw);
			for (const notify of this.#changed) notify();
		});
		socket.accept();
	}

	static async open(from?: number): Promise<Tab> {
		const query = from === undefined ? "" : `?from=${from}`;
		const response = await SELF.fetch(`https://agent.test/api/chat${query}`, {
			headers: { Upgrade: "websocket", Cookie: session.cookie, Origin: ORIGIN },
		});
		if (response.webSocket === null) throw new Error(`No socket: ${response.status}`);
		return new Tab(response.webSocket);
	}

	until(check: (view: ConversationView) => boolean, ms = 20_000): Promise<ConversationView> {
		return new Promise((resolve, reject) => {
			const done = () => {
				if (this.raw === undefined || !check(this.raw)) return;
				this.#changed.delete(done);
				clearTimeout(timer);
				resolve(this.raw);
			};
			const timer = setTimeout(() => {
				this.#changed.delete(done);
				reject(new Error(`Timed out with ${this.raw?.entries.length} entries`));
			}, ms);
			this.#changed.add(done);
			done();
		});
	}

	async burst(label: string, entryCount: number): Promise<void> {
		const count = Math.ceil(entryCount / 2);
		for (let n = 0; n < count; n++)
			this.socket.send(JSON.stringify({ type: "send", id: `${label}-${n}`, text: `${label} ${n}` }));
		const last = `${label} ${count - 1}`;
		await this.until((view) => {
			const at = view.entries.findIndex((entry) => text(entry) === last);
			const live = view.docs["pi.live"] as LiveState | undefined;
			return at !== -1 && at < view.entries.length - 1 && live?.run === undefined;
		}, 50_000);
	}

	close(): void {
		this.socket.close();
	}
}

export const entryIds = (view: TranscriptView) =>
	view.items.flatMap((item) => (item.kind === "entry" ? [item.entry.id] : []));
