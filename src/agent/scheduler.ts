import type { Harness, Wake } from "@earendil-works/pi-durable";

const HEARTBEAT_MS = 30_000;
export const WAIT_BUDGET_MS = 10 * 60_000;

function nextAlarm(now: number, wake: Wake, routineDueAt: number | undefined): number | undefined {
	const candidates = [wake.active ? now + HEARTBEAT_MS : undefined, wake.at, routineDueAt].filter(
		(at): at is number => at !== undefined,
	);
	return candidates.length === 0 ? undefined : Math.min(...candidates);
}

export type SchedulerDeps = {
	storage: Pick<DurableObjectStorage, "getAlarm" | "setAlarm" | "deleteAlarm">;
	now(): number;
	harness(): Pick<Harness, "wake" | "resume">;
	nextDueAt(): Promise<number | undefined>;
	work(): Promise<void>;
	budgetMs(): number;
};

export class Scheduler {
	readonly #deps: SchedulerDeps;
	#arming: Promise<void> = Promise.resolve();
	#waiting: Promise<void> | undefined;
	#wakeChanged: (() => void) | undefined;

	constructor(deps: SchedulerDeps) {
		this.#deps = deps;
	}

	async retryOpenOnFailure(): Promise<void> {
		const { storage, now } = this.#deps;
		const retryAt = now() + HEARTBEAT_MS;
		const current = await storage.getAlarm();
		if (current === null || current > retryAt) await storage.setAlarm(retryAt);
	}

	arm({ beforeWork = false, wake }: { beforeWork?: boolean; wake?: Wake | undefined } = {}): Promise<void> {
		const { storage, now, harness, nextDueAt } = this.#deps;
		const armed = this.#arming.then(async () => {
			const current = wake ?? harness().wake();
			const at = nextAlarm(now(), { ...current, active: beforeWork || current.active }, await nextDueAt());
			return at === undefined ? storage.deleteAlarm() : storage.setAlarm(at);
		});
		this.#arming = armed.catch(() => undefined);
		return armed;
	}

	wakeChanged(): void {
		this.#wakeChanged?.();
	}

	async onAlarm(): Promise<void> {
		await this.#wakeStep();
		if (this.#waiting !== undefined || !this.#deps.harness().wake().active) return;
		this.#waiting = this.#waitWhileActive(this.#deps.now() + this.#deps.budgetMs()).finally(() => {
			this.#waiting = undefined;
		});
		await this.#waiting;
		await this.arm();
	}

	async recoverLost(): Promise<void> {
		await this.#wakeStep();
	}

	async #waitWhileActive(deadline: number): Promise<void> {
		const { now, harness, nextDueAt } = this.#deps;
		let wake = harness().wake();
		while (wake.active) {
			const due = await nextDueAt();
			const at = now();
			if (at >= deadline || (due !== undefined && at >= due)) return;
			const until = Math.min(deadline, due ?? deadline, wake.at ?? deadline);
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, until - at);
				this.#wakeChanged = () => {
					clearTimeout(timer);
					resolve();
				};
			});
			this.#wakeChanged = undefined;
			if (wake.at !== undefined && now() >= wake.at) harness().resume();
			wake = harness().wake();
		}
	}

	async #wakeStep(): Promise<void> {
		await this.arm({ beforeWork: true });
		this.#deps.harness().resume();
		await this.#deps.work();
		await this.arm();
	}
}
