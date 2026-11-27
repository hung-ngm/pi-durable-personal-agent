import { nullable, obj, opt, type Schema, type Static, str } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import type { PersonalInfo } from "../../../shared/contracts";
import type { Db } from "../db";
import { type Parsed, parser, trimmed } from "./parse";

const FIELDS = {
	firstName: { max: 200 },
	lastName: { max: 200 },
	email: { max: 320, check: (value: string) => value.length >= 3 && formats.email?.(value) === true },
	phone: { max: 100 },
	dateOfBirth: { max: 10, check: (value: string) => formats.date?.(value) === true },
	addressLine1: { max: 300 },
	addressLine2: { max: 300 },
	city: { max: 200 },
	region: { max: 200 },
	postalCode: { max: 100 },
	countryCode: { max: 2, check: (value: string) => /^[A-Za-z]{2}$/.test(value) },
} satisfies Record<string, { max: number; check?: (value: string) => boolean }>;

type Field = keyof typeof FIELDS;

const FIELD_NAMES: readonly Field[] = [
	"firstName",
	"lastName",
	"email",
	"phone",
	"dateOfBirth",
	"addressLine1",
	"addressLine2",
	"city",
	"region",
	"postalCode",
	"countryCode",
];

const fieldSchema = (name: Field) =>
	nullable(
		str(
			name === "dateOfBirth" ? { maxLength: 10, description: "YYYY-MM-DD" } : { maxLength: FIELDS[name].max },
		),
	);

const PERSONAL_INFO_FIELDS = {
	firstName: fieldSchema("firstName"),
	lastName: fieldSchema("lastName"),
	email: fieldSchema("email"),
	phone: fieldSchema("phone"),
	dateOfBirth: fieldSchema("dateOfBirth"),
	addressLine1: fieldSchema("addressLine1"),
	addressLine2: fieldSchema("addressLine2"),
	city: fieldSchema("city"),
	region: fieldSchema("region"),
	postalCode: fieldSchema("postalCode"),
	countryCode: fieldSchema("countryCode"),
};

const PersonalInfoSchema: Schema<PersonalInfo> = obj(PERSONAL_INFO_FIELDS);

export const PersonalInfoPatchSchema = obj({
	firstName: opt(PERSONAL_INFO_FIELDS.firstName),
	lastName: opt(PERSONAL_INFO_FIELDS.lastName),
	email: opt(PERSONAL_INFO_FIELDS.email),
	phone: opt(PERSONAL_INFO_FIELDS.phone),
	dateOfBirth: opt(PERSONAL_INFO_FIELDS.dateOfBirth),
	addressLine1: opt(PERSONAL_INFO_FIELDS.addressLine1),
	addressLine2: opt(PERSONAL_INFO_FIELDS.addressLine2),
	city: opt(PERSONAL_INFO_FIELDS.city),
	region: opt(PERSONAL_INFO_FIELDS.region),
	postalCode: opt(PERSONAL_INFO_FIELDS.postalCode),
	countryCode: opt(PERSONAL_INFO_FIELDS.countryCode),
});

export type { PersonalInfo } from "../../../shared/contracts";

type PersonalInfoPatch = Static<typeof PersonalInfoPatchSchema>;

const EMPTY_PERSONAL_INFO: PersonalInfo = {
	firstName: null,
	lastName: null,
	email: null,
	phone: null,
	dateOfBirth: null,
	addressLine1: null,
	addressLine2: null,
	city: null,
	region: null,
	postalCode: null,
	countryCode: null,
};

function cleanField(name: Field, value: string | null): Parsed<string | null> {
	if (value === null) return { ok: true, value: null };
	const spec: { max: number; check?: (value: string) => boolean } = FIELDS[name];
	const text = trimmed(value, name, spec.max);
	if (!text.ok) return text;
	if (spec.check !== undefined && !spec.check(text.value))
		return { ok: false, error: `${name} is not valid.` };
	return { ok: true, value: name === "countryCode" ? text.value.toUpperCase() : text.value };
}

function cleanPatch(input: PersonalInfoPatch): Parsed<Partial<PersonalInfo>> {
	const out: Partial<PersonalInfo> = {};
	for (const name of FIELD_NAMES) {
		const value = input[name];
		if (value === undefined) continue;
		const cleaned = cleanField(name, value);
		if (!cleaned.ok) return cleaned;
		out[name] = cleaned.value;
	}
	return { ok: true, value: out };
}

export const parsePersonalInfo = parser(PersonalInfoSchema, (value) => {
	const cleaned = cleanPatch(value);
	return cleaned.ok ? { ok: true, value: { ...EMPTY_PERSONAL_INFO, ...cleaned.value } } : cleaned;
});

export const parsePersonalInfoPatch = parser(PersonalInfoPatchSchema, (value) => {
	if (Object.keys(value).length === 0)
		return { ok: false, error: "Provide at least one profile field to update or remove." };
	return cleanPatch(value);
});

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
