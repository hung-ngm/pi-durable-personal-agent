import type { Op } from "@earendil-works/chord/delta";
import type { ConversationView, EntryRecord } from "@earendil-works/pi-durable";

export const MAX_TEXT = 32_000;

export const MAX_FACTS = 100;

export const MAX_WORKSTREAMS = 100;

export const handleOf = (name: string) => `{{vault:${name}}}`;

export type Me = { email: string; telegramLinked: boolean };

export type ApiError = { error: string; code?: string };

export type LinkCode = { code: string; url: string; username: string; expiresAt: number };

export type ApprovalCard = { id: string; tool: string; arguments: string; expiresAt: number };

export type BrowserCard = {
	id: string;
	title: string;
	domains: string[];
	startedAt: number;
	state: "working" | "waiting";
	browser: boolean;
};

export type VaultKind = "login" | "card" | "note";

export type VaultItem = {
	id: string;
	name: string;
	kind: VaultKind;
	label: string;
	hint: string;
	origins: string[];
};

export type VaultSetup = { id: string; kind: VaultKind; name: string; label: string; origin: string };

export type VaultPayload =
	| { kind: "login"; username: string; password: string }
	| {
			kind: "card";
			number: string;
			holder: string;
			expMonth: number;
			expYear: number;
			code: string;
			postalCode: string;
	  }
	| { kind: "note"; value: string };

export type ChannelId = "web" | "telegram";

export const MESSAGE_ENTRY = "app.message";

export type MessageEntryData = { inbound: `${ChannelId}:${string}`; channel: ChannelId };

export type VaultEntryKind = "app.vault_saved" | "app.vault_dismissed";

export type VaultEntryData = { setupId: string; name: string; channel: ChannelId };

export type ClientFrame =
	| { type: "send"; id: string; text: string }
	| { type: "decide"; approvalId: string; allow: boolean };

export type ServerFrame =
	| { type: "view"; view: ConversationView }
	| { type: "ops"; ops: readonly Op[] }
	| { type: "approvals"; approvals: ApprovalCard[] }
	| { type: "setups"; setups: VaultSetup[] }
	| { type: "browser"; cards: BrowserCard[] };

export type EntryPage = { entries: EntryRecord[]; more: boolean };

export type GoogleLink =
	| { status: "unlinked" }
	| { status: "linked"; accountId: string; email: string; missingScopes: string[] };

export type PersonalInfo = {
	firstName: string | null;
	lastName: string | null;
	email: string | null;
	phone: string | null;
	dateOfBirth: string | null;
	addressLine1: string | null;
	addressLine2: string | null;
	city: string | null;
	region: string | null;
	postalCode: string | null;
	countryCode: string | null;
};

export type ProfileFact = { id: string; text: string; updatedAt: number };

export type WorkstreamStatus = "active" | "waiting" | "completed" | "cancelled";

export type Source = { reference: string; observation: string; observedAt: string };

export type WorkstreamContent = {
	title: string;
	objective: string;
	status: WorkstreamStatus;
	notes: string;
	nextStep: string;
	sources: Source[];
};

export type WorkstreamRecord = {
	id: string;
	revision: number;
	content: WorkstreamContent;
	updatedAt: string;
};

export type Memory = { personalInfo: PersonalInfo; profile: ProfileFact[]; workstreams: WorkstreamRecord[] };

export type Timing =
	| { kind: "once"; at: number }
	| { kind: "interval"; anchoredAt: number; everyMinutes: number }
	| { kind: "calendar"; repeat: "daily" | "weekdays"; time: string; tz: string }
	| { kind: "calendar"; repeat: "weekly"; weekday: number; time: string; tz: string };

export type MissedRunRule = "skip" | "run_once";

export type RoutineStatus = "active" | "paused" | "done";

export type Routine = {
	id: string;
	title: string;
	instruction: string;
	timing: Timing;
	missed: MissedRunRule;
	status: RoutineStatus;
	nextRunAt: number | null;
	failures: number;
};

export type MemoryResponse = Memory & { routines: Routine[] };
