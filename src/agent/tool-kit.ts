import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import type { Sandbox } from "../container/protocol";
import type { Web } from "../integrations/exa";
import type { Google } from "../integrations/google";
import type { Browsers } from "../integrations/kernel";
import type { Db } from "./core/db";
import type { ReplyTask } from "./core/reply";
import type { Approval } from "./domains/approvals/approvals";
import type { DeniedHosts } from "./domains/sandbox/egress";
import type { Vault } from "./domains/vault/vault";

export type BrowserModel = { model: ModelRef; thinkingLevel: ModelThinkingLevel };

export type SendOutcome = { kind: "sent" } | { kind: "not_sent"; reason: string };

export type AgentDeps = {
	db: Db;
	now(): number;
	reply: ReplyTask;
	sendToOwner(key: string, text: string): Promise<SendOutcome>;
	routinesChanged(): Promise<void>;
	approvalOpened(approval: Approval): Promise<number | undefined>;
	approvalClosed(approval: Approval): Promise<void>;
	vault: Vault;
	syncUi(): Promise<void>;
	appUrl: string;
	mailDomain: string;
	web: Web;
	google: Google;
	browsers: Browsers;
	files: R2Bucket;
	browserProfile: string;
	browserModel: BrowserModel;
	sandbox: Sandbox;
	sandboxDenied: DeniedHosts;
	previewDomain: string | null;
	devTools: boolean;
};
