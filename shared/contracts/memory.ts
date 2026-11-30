import type { Routine } from "./routines";

export const MAX_FACTS = 100;

export const MAX_WORKSTREAMS = 100;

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
	content: WorkstreamContent;
	updatedAt: string;
};

export type Memory = { personalInfo: PersonalInfo; profile: ProfileFact[]; workstreams: WorkstreamRecord[] };

export type MemoryResponse = Memory & { routines: Routine[] };
