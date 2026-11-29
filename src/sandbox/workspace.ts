import type { DirectoryBackupRecord } from "@cloudflare/sandbox";

export const IDLE_MS = 10 * 60_000;
export const SAVE_AGE_MS = 15 * 60_000;
export const GIVE_UP_MS = 6 * 60 * 60_000;

export type SaveProblem = { kind: "failing" | "lost"; error: string };

export type Saved = {
	last: { record: DirectoryBackupRecord; at: number } | null;
	stale: DirectoryBackupRecord[];
	failed: (SaveProblem & { since: number }) | null;
};

export const NOTHING_SAVED: Saved = { last: null, stale: [], failed: null };

export const saveDue = (saved: Saved, startedAt: number, now: number): boolean =>
	now - Math.max(saved.last?.at ?? 0, startedAt) > SAVE_AGE_MS;

export const givenUp = (saved: Saved, now: number): boolean =>
	saved.failed !== null && now - saved.failed.since >= GIVE_UP_MS;

export const afterSave = (saved: Saved, record: DirectoryBackupRecord, at: number): Saved => ({
	last: { record, at },
	stale: saved.last === null ? saved.stale : [...saved.stale, saved.last.record],
	failed: saved.failed?.kind === "lost" ? saved.failed : null,
});

export const afterFailure = (saved: Saved, error: string, now: number): Saved => ({
	...saved,
	failed: { kind: "failing", error, since: saved.failed?.kind === "failing" ? saved.failed.since : now },
});
