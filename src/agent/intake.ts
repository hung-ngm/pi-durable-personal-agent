import type { ChannelId } from "../channels/channel";

export type InboundId = `${ChannelId}:${string}`;

export type Inbound =
	| { id: `web:${string}`; channel: "web"; kind: "message"; text: string }
	| {
			id: `telegram:${number}`;
			channel: "telegram";
			kind: "message";
			text: string;
			chatId: string;
			images: string[];
	  };

/** The transcript entry an inbound message is placed as. Its data names the inbound, so a client can match its outbox. */
export const MESSAGE_ENTRY = "app.message";
export type MessageEntryData = { inbound: InboundId; channel: ChannelId };

export function modelText(inbound: Inbound): string {
	if (inbound.channel === "web" || inbound.images.length === 0) return inbound.text;
	const photos = inbound.images.map((key) => `[The owner sent a photo, stored as ${key}.]`).join("\n");
	return inbound.text === "" ? photos : `${inbound.text}\n${photos}`;
}
