import { useMemo, useSyncExternalStore } from "react";

export type Store<T> = { get(): T; subscribe(listener: () => void): () => void };

export function useStore<T>(store: Store<T>): T {
	return useSyncExternalStore(store.subscribe, store.get, store.get);
}

export type Writable<T> = Store<T> & { set(next: T): void };

export function store<T>(initial: T, start?: (self: Writable<T>) => () => void): Writable<T> {
	let value = initial;
	let stop: (() => void) | undefined;
	const listeners = new Set<() => void>();
	const self: Writable<T> = {
		get: () => value,
		set(next) {
			if (Object.is(next, value)) return;
			value = next;
			for (const listener of [...listeners]) listener();
		},
		subscribe(listener) {
			listeners.add(listener);
			if (listeners.size === 1 && start !== undefined) stop = start(self);
			return () => {
				listeners.delete(listener);
				if (listeners.size === 0) {
					stop?.();
					stop = undefined;
				}
			};
		},
	};
	return self;
}

export type Query<T> = Store<T | undefined> & { refresh(): Promise<void> };

const UNREADABLE = Symbol("unreadable");

export type QueryOptions<T> = { pollMs?: number | undefined; fallback?: T | undefined };

export function query<T>(url: string, options: QueryOptions<T> = {}): Query<T> {
	let issued = 0;
	let applied = 0;
	const refresh = async () => {
		const seq = ++issued;
		const response = await fetch(url).catch(() => undefined);
		const body: T | typeof UNREADABLE = response?.ok
			? await response.json().catch(() => UNREADABLE)
			: UNREADABLE;
		if (seq < applied) return;
		if (body !== UNREADABLE) {
			applied = seq;
			state.set(body);
		} else if (options.fallback !== undefined && (response?.ok === false || state.get() === undefined)) {
			applied = seq;
			state.set(options.fallback);
		}
	};
	const state = store<T | undefined>(undefined, () => {
		void refresh();
		if (options.pollMs === undefined) return () => undefined;
		const timer = setInterval(() => void refresh(), options.pollMs);
		return () => clearInterval(timer);
	});
	return { get: state.get, subscribe: state.subscribe, refresh };
}

export function useQuery<T>(url: string, options: QueryOptions<T> = {}): [T | undefined, Query<T>] {
	const { pollMs, fallback } = options;
	const made = useMemo(() => query<T>(url, { pollMs, fallback }), [url, pollMs, fallback]);
	return [useStore(made), made];
}

export const clock = store(Date.now(), (self) => {
	const timer = setInterval(() => self.set(Date.now()), 1000);
	self.set(Date.now());
	return () => clearInterval(timer);
});
