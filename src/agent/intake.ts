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
