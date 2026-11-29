import type { Db } from "../db";

export type ImageSource = "viewport" | "full_page" | "element" | "image_resource";

export type BrowserImage = { id: string; label: string; mediaType: string; key: string };

export const IMAGE_TYPES: ReadonlySet<string> = new Set([
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
]);

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export const MAX_REPLY_IMAGES = 4;

export const IMAGE_ID = /^i[0-9a-f]{32}$/;

const REFERENCE = /!\[([^\]\n]*)\]\(\/artifacts\/([A-Za-z0-9]+)\)/g;

const SELECT = "SELECT id, label, media_type AS mediaType, key FROM browser_images";

export const imageReference = (image: { id: string; label: string }) =>
	`![${image.label.replace(/[[\]\n]/g, " ")}](/artifacts/${image.id})`;

export async function saveImage(
	db: Db,
	files: R2Bucket,
	image: { id: string; taskId: string; label: string; source: ImageSource; mediaType: string },
	bytes: Uint8Array,
	now: number,
): Promise<void> {
	const key = `browser-images/${image.id}`;
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
	const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
	await files.put(key, bytes, { httpMetadata: { contentType: image.mediaType }, sha256 });
	await db.run(
		`INSERT INTO browser_images (id, task_id, label, media_type, byte_size, sha256, key, source, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT (id) DO UPDATE SET label = excluded.label, media_type = excluded.media_type,
		 byte_size = excluded.byte_size, sha256 = excluded.sha256, source = excluded.source`,
		image.id,
		image.taskId,
		image.label,
		image.mediaType,
		bytes.byteLength,
		sha256,
		key,
		image.source,
		now,
	);
}

export async function findImages(db: Db, ids: readonly string[]): Promise<BrowserImage[]> {
	if (ids.length === 0) return [];
	const rows = await db.all<BrowserImage>(`${SELECT} WHERE id IN (${ids.map(() => "?").join(", ")})`, ...ids);
	const byId = new Map(rows.map((row) => [row.id, row]));
	return ids.flatMap((id) => byId.get(id) ?? []);
}

export async function taskImageIds(db: Db, taskId: string): Promise<Set<string>> {
	const rows = await db.all<{ id: string }>("SELECT id FROM browser_images WHERE task_id = ?", taskId);
	return new Set(rows.map((row) => row.id));
}

export function imageReferences(text: string): { text: string; ids: string[] } {
	const ids = [...text.matchAll(REFERENCE)].flatMap((match) => (match[2] === undefined ? [] : [match[2]]));
	const stripped = text
		.replace(REFERENCE, "")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return { text: stripped, ids: [...new Set(ids)] };
}
