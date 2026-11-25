import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { LiveDoc, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { ChannelId } from "../channels/channel";

export type InboundId = `${ChannelId}:${string}`;

export type Inbound =
	| { id: `web:${string}`; channel: "web"; kind: "message"; text: string }
	| { id: InboundId; channel: ChannelId; kind: "decision"; approvalId: string; allow: boolean }
	| {
			id: `telegram:${number}`;
			channel: "telegram";
			kind: "message";
			text: string;
			chatId: string;
			images: string[];
	  };

export const MESSAGE_ENTRY = "app.message";
export type MessageEntryData = { inbound: InboundId; channel: ChannelId };

export type MessageInbound = Extract<Inbound, { kind: "message" }>;

export function modelText(inbound: MessageInbound): string {
	if (inbound.channel === "web" || inbound.images.length === 0) return inbound.text;
	const photos = inbound.images.map((key) => `[The owner sent a photo, stored as ${key}.]`).join("\n");
	return inbound.text === "" ? photos : `${inbound.text}\n${photos}`;
}

function channelOf(data: JsonValue | undefined): ChannelId {
	const web = typeof data === "object" && data !== null && !Array.isArray(data) && data.channel === "web";
	return web ? "web" : "telegram";
}

export function inputChannel(
	api: Pick<ToolExecutionApi, "commit" | "conversationId">,
	context: Context,
): Promise<ChannelId> {
	return api.commit(async (tx) => {
		const live = await tx.doc(LiveDoc, api.conversationId);
		const input = live.run?.inputs.at(-1);
		const submission = input === undefined ? undefined : await tx.submission(input);
		const entry = submission?.entry === undefined ? undefined : await tx.entry(submission.entry);
		return channelOf(entry?.data);
	}, context);
}
