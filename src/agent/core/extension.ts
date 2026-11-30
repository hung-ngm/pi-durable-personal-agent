import type { ConversationId, HookRegistration } from "@earendil-works/pi-durable";
import type { Mode } from "./modes";
import type { AppTool } from "./tools";

export type SectionKey = "persona" | "personal_info" | "profile" | "workstreams" | "routine" | "sandbox";

export type SectionView = { mode: Mode; conversationId: ConversationId };

export type DomainExtension = {
	name: string;
	tools?: readonly AppTool[];
	sections?: {
		readonly [K in SectionKey]?: (view: SectionView) => Promise<string | undefined> | string | undefined;
	};
	hooks?: readonly HookRegistration[];
};
