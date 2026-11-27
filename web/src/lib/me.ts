import type { Me } from "../../../shared/contracts";
import { query, store } from "./store";

export const me = query<Me | null>("/api/me", { fallback: null });

export const meWhileLinking = store(undefined, () => {
	const timer = setInterval(() => void me.refresh(), 3000);
	return () => clearInterval(timer);
});
