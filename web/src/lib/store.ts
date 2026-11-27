import { useState, useSyncExternalStore } from "react";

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

export function query<T>(url: string, options: { pollMs?: number; fallback?: T } = {}): Query<T> {
	const refresh = async () => {
		const response = await fetch(url).catch(() => undefined);
		if (response?.ok) {
			const body: T = await response.json();
			state.set(body);
		} else if (options.fallback !== undefined && response !== undefined) {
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

export function useQuery<T>(
	url: string,
	options?: { pollMs?: number; fallback?: T },
): [T | undefined, Query<T>] {
	const [made] = useState(() => query<T>(url, options));
	return [useStore(made), made];
}

export const clock = store(Date.now(), (self) => {
	const timer = setInterval(() => self.set(Date.now()), 1000);
	self.set(Date.now());
	return () => clearInterval(timer);
});
