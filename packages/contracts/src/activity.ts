import type { Routine } from "./routines";

export type AuditStatus = "started" | "succeeded" | "failed" | "blocked" | "outcome_unknown";

export type AuditEntry = {
	key: string;
	action: string;
	detail: string;
	status: AuditStatus;
	outcome: string | null;
	startedAt: number;
	endedAt: number | null;
};

export type AuditPage = { rows: AuditEntry[]; next: string | null };

export type BrowserTaskSummary = {
	id: string;
	title: string;
	status: "running" | "success" | "failure" | "error" | "cancelled";
	domains: string[];
	startedAt: number;
	completedAt: number | null;
	message: string | null;
};

export type SandboxSession = { id: string; startedAt: number; endedAt: number | null };
export type SandboxHost = { host: string; approvedAt: number };
export type SandboxPort = { port: number; createdAt: number };

export type Activity = {
	audit: AuditPage;
	routines: Routine[];
	browserTasks: BrowserTaskSummary[];
	sandbox: { sessions: SandboxSession[]; hosts: SandboxHost[]; ports: SandboxPort[] };
};
