import { query, store } from "./store";

export type Me = { email: string; telegramLinked: boolean };

export const me = query<Me | null>("/api/me", { fallback: null });

export const meWhileLinking = store(undefined, () => {
	const timer = setInterval(() => void me.refresh(), 3000);
	return () => clearInterval(timer);
});
