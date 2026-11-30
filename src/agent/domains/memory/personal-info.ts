import { nullable, obj, opt, type Schema, type Static, str } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import type { PersonalInfo } from "../../../../shared/contracts";
import { type Parsed, parser, trimmed } from "../../../lib/parse";
import type { Db } from "../../core/db";

type Field = keyof PersonalInfo;

type FieldSpec = { max: number; format?: string; check?: (value: string) => boolean };

const FIELDS: Record<Field, FieldSpec> = {
	firstName: { max: 200 },
	lastName: { max: 200 },
	email: { max: 320, check: (value) => value.length >= 3 && formats.email?.(value) === true },
	phone: { max: 100 },
	dateOfBirth: { max: 10, format: "YYYY-MM-DD", check: (value) => formats.date?.(value) === true },
	addressLine1: { max: 300 },
	addressLine2: { max: 300 },
	city: { max: 200 },
	region: { max: 200 },
	postalCode: { max: 100 },
	countryCode: { max: 2, check: (value) => /^[A-Za-z]{2}$/.test(value) },
};

const isField = (name: string): name is Field => Object.hasOwn(FIELDS, name);

const FIELD_NAMES: readonly Field[] = Object.keys(FIELDS).filter(isField);

const eachField = <T>(make: (name: Field, spec: FieldSpec) => T): Record<Field, T> => ({
	firstName: make("firstName", FIELDS.firstName),
	lastName: make("lastName", FIELDS.lastName),
	email: make("email", FIELDS.email),
	phone: make("phone", FIELDS.phone),
	dateOfBirth: make("dateOfBirth", FIELDS.dateOfBirth),
	addressLine1: make("addressLine1", FIELDS.addressLine1),
	addressLine2: make("addressLine2", FIELDS.addressLine2),
	city: make("city", FIELDS.city),
	region: make("region", FIELDS.region),
	postalCode: make("postalCode", FIELDS.postalCode),
	countryCode: make("countryCode", FIELDS.countryCode),
});

const PERSONAL_INFO_FIELDS = eachField((_, spec) =>
	nullable(str({ description: spec.format ?? `At most ${spec.max} characters` })),
);

const PersonalInfoSchema: Schema<PersonalInfo> = obj(PERSONAL_INFO_FIELDS);

export const PersonalInfoPatchSchema = obj(eachField((name) => opt(PERSONAL_INFO_FIELDS[name])));

type PersonalInfoPatch = Static<typeof PersonalInfoPatchSchema>;

const EMPTY_PERSONAL_INFO: PersonalInfo = eachField(() => null);

function cleanField(
	name: Field,
	value: string | null,
	mask: (text: string) => string,
): Parsed<string | null> {
	if (value === null) return { ok: true, value: null };
	const spec = FIELDS[name];
	const text = trimmed(mask(value), name, spec.max);
	if (!text.ok) return text;
	if (spec.check !== undefined && !spec.check(text.value))
		return { ok: false, error: `${name} is not valid.` };
	return { ok: true, value: name === "countryCode" ? text.value.toUpperCase() : text.value };
}

function cleanPatch(input: PersonalInfoPatch, mask: (text: string) => string): Parsed<Partial<PersonalInfo>> {
	const out: Partial<PersonalInfo> = {};
	for (const name of FIELD_NAMES) {
		const value = input[name];
		if (value === undefined) continue;
		const cleaned = cleanField(name, value, mask);
		if (!cleaned.ok) return cleaned;
		out[name] = cleaned.value;
	}
	return { ok: true, value: out };
}

export const parsePersonalInfo = parser(PersonalInfoSchema, (value) => {
	const cleaned = cleanPatch(value, (text) => text);
	return cleaned.ok ? { ok: true, value: { ...EMPTY_PERSONAL_INFO, ...cleaned.value } } : cleaned;
});

export function refinePersonalInfoPatch(
	input: PersonalInfoPatch,
	mask: (text: string) => string,
): Parsed<Partial<PersonalInfo>> {
	if (Object.keys(input).length === 0)
		return { ok: false, error: "Provide at least one profile field to update or remove." };
	return cleanPatch(input, mask);
}

const COLUMNS = FIELD_NAMES.join(", ");

export async function readPersonalInfo(db: Pick<Db, "get">): Promise<PersonalInfo> {
	return (
		(await db.get<PersonalInfo>(`SELECT ${COLUMNS} FROM personal_info WHERE id = 1`)) ?? EMPTY_PERSONAL_INFO
	);
}

export function hasPersonalInfo(info: PersonalInfo): boolean {
	return FIELD_NAMES.some((name) => info[name] !== null);
}

export function updatePersonalInfo(db: Db, patch: Partial<PersonalInfo>): Promise<PersonalInfo> {
	return db.transaction(async (tx) => {
		const next = { ...(await readPersonalInfo(tx)), ...patch };
		await tx.run(
			`INSERT INTO personal_info (id, ${COLUMNS}) VALUES (1, ${FIELD_NAMES.map(() => "?").join(", ")})
			ON CONFLICT (id) DO UPDATE SET ${FIELD_NAMES.map((name) => `${name} = excluded.${name}`).join(", ")}`,
			...FIELD_NAMES.map((name) => next[name]),
		);
		return next;
	});
}
