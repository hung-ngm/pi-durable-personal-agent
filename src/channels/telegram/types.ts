import type { ChannelId } from "../../../shared/contracts";

export type ChannelLimits = {
	perChatPerSecond: number;
	maxTextLength: number;
};

export type SendResult =
	| { kind: "sent" }
	| { kind: "retry"; afterSeconds: number }
	| { kind: "rejected"; detail: string }
	| { kind: "unknown"; detail: string };

type DeliveryOutcome = { status: "succeeded" | "failed" | "outcome_unknown"; outcome: string | null };

export function deliveryOutcome(result: SendResult): DeliveryOutcome {
	switch (result.kind) {
		case "sent":
			return { status: "succeeded", outcome: null };
		case "retry":
			return { status: "failed", outcome: `rate limited, retry after ${result.afterSeconds} s` };
		case "rejected":
			return { status: "failed", outcome: result.detail };
		case "unknown":
			return { status: "outcome_unknown", outcome: result.detail };
	}
}

export type ReplyImage = { label: string; mediaType: string; bytes: Uint8Array };

export type Channel = {
	id: ChannelId;
	limits: ChannelLimits;
	chunk(text: string): string[];
	send(to: string, text: string): Promise<SendResult>;
	sendImages?(to: string, images: ReplyImage[]): Promise<SendResult>;
};
