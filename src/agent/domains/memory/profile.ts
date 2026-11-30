import { obj, opt, str } from "@earendil-works/pi-schema";
import { MAX_FACTS, type ProfileFact } from "../../../../shared/contracts";
import { parser, trimmed } from "../../../lib/parse";
import type { Db } from "../../core/db";

export const MAX_FACT_LENGTH = 300;

const FactText = str({
	maxLength: MAX_FACT_LENGTH,
	description: "One stable fact or preference, in a sentence.",
});

export const FactSchema = obj({ text: FactText });

export const SaveFactSchema = obj({
	id: opt(str({ maxLength: 64, description: "The id of a fact to replace. Omit to add a new fact." })),
	text: FactText,
});

export const refineFact = (text: string) => trimmed(text, "text", MAX_FACT_LENGTH);

export const parseFact = parser(FactSchema, ({ text }) => refineFact(text));

export type FactResult =
	| { kind: "saved"; fact: ProfileFact }
	| { kind: "missing"; message: string }
	| { kind: "full"; message: string };

export function listFacts(db: Pick<Db, "all">): Promise<ProfileFact[]> {
	return db.all<ProfileFact>(
		"SELECT id, text, updated_at AS updatedAt FROM profile_facts ORDER BY updated_at, id",
	);
}

export function addFact(db: Db, id: string, text: string, now: number): Promise<FactResult> {
	return db.transaction(async (tx) => {
		const existing = await tx.get<ProfileFact>(
			"SELECT id, text, updated_at AS updatedAt FROM profile_facts WHERE id = ?",
			id,
		);
		if (existing !== undefined) return { kind: "saved", fact: existing };
		const count = (await tx.get<{ n: number }>("SELECT count(*) AS n FROM profile_facts"))?.n ?? 0;
		if (count >= MAX_FACTS)
			return {
				kind: "full",
				message: `The profile is full (${MAX_FACTS} facts). Ask which fact to forget before adding another.`,
			};
		await tx.run("INSERT INTO profile_facts (id, text, updated_at) VALUES (?, ?, ?)", id, text, now);
		return { kind: "saved", fact: { id, text, updatedAt: now } };
	});
}

export async function replaceFact(db: Db, id: string, text: string, now: number): Promise<FactResult> {
	const changed = await db.runCounted(
		"UPDATE profile_facts SET text = ?, updated_at = ? WHERE id = ?",
		text,
		now,
		id,
	);
	if (changed === 0) return { kind: "missing", message: `There is no profile fact ${id}.` };
	return { kind: "saved", fact: { id, text, updatedAt: now } };
}

export async function forgetFact(db: Db, id: string): Promise<boolean> {
	return (await db.runCounted("DELETE FROM profile_facts WHERE id = ?", id)) > 0;
}
