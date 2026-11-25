export type ChannelId = "web";

/** `web:<client message id>`. It becomes the Pi `requestId`, so the same message delivered twice is one submission. */
export type InboundId = `${ChannelId}:${string}`;

export type Inbound = { id: InboundId; channel: ChannelId; kind: "message"; text: string };

/** The transcript entry an inbound message is placed as. Its data names the inbound, so a client can match its outbox. */
export const MESSAGE_ENTRY = "app.message";
export type MessageEntryData = { inbound: InboundId; channel: ChannelId };
