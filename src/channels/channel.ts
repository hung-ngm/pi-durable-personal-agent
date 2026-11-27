export type ChannelId = "web" | "telegram";

export type ChannelLimits = {
	perChatPerSecond: number;
	perGroupPerMinute: number;
	totalPerSecond: number;
	maxTextLength: number;
};

export type SendResult =
	| { kind: "sent" }
	| { kind: "retry"; afterSeconds: number }
	| { kind: "rejected"; detail: string }
	| { kind: "unknown"; detail: string };

export type ReplyImage = { label: string; mediaType: string; bytes: Uint8Array };

export type Channel = {
	id: ChannelId;
	limits: ChannelLimits;
	chunk(text: string): string[];
	send(to: string, text: string): Promise<SendResult>;
	sendImages?(to: string, images: ReplyImage[]): Promise<SendResult>;
};
