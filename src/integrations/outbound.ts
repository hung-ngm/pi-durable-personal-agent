export const sendOutbound = (request: Request, timeLimitMs?: number): Promise<Response> =>
	fetch(
		request,
		timeLimitMs === undefined
			? { redirect: "manual" }
			: { redirect: "manual", signal: AbortSignal.timeout(timeLimitMs) },
	);
