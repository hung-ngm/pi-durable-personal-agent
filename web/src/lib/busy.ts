import { useRef, useState } from "react";

export function useBusy(): [boolean, (work: () => Promise<void>) => Promise<void>] {
	const [busy, setBusy] = useState(false);
	const running = useRef(false);
	const run = async (work: () => Promise<void>) => {
		if (running.current) return;
		running.current = true;
		setBusy(true);
		try {
			await work();
		} finally {
			running.current = false;
			setBusy(false);
		}
	};
	return [busy, run];
}
