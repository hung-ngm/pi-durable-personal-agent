import {
	defineExtension,
	defineSignal,
	hook,
	type ToolExecutionResult,
	ToolTask,
} from "@earendil-works/pi-durable";
import { bool, obj } from "@earendil-works/pi-schema";
import { recordBlocked, settleAudit, startAudit, TOOL_AUDIT_PREFIX } from "../audit";
import type { Db } from "../db";
import type { Mask } from "../vault/mask";
import { APPROVAL_TTL_MS, type Approval, closeApproval, type Decided, openApproval } from "./approvals";
import { actionHash, canonicalJson, type Risk } from "./policy";

export const Decision = defineSignal({ name: "app.approval", version: 1, schema: obj({ allow: bool() }) });

export type GateDeps = {
	db: Db;
	now(): number;
	approvalOpened(approval: Approval): Promise<number | undefined>;
	approvalClosed(approval: Approval): Promise<void>;
	sendToOwner(key: string, text: string): Promise<unknown>;
	mask: Mask;
	riskOf(tool: string): Risk | undefined;
};

const CUT_OFF = new Set(["interrupted", "restart_limit", "aborted", "abandoned"]);

const BLOCKED: Record<Exclude<Decided, "approved">, string> = {
	denied: "The owner denied this action, so it did not run.",
	expired: "The owner did not answer within 30 minutes, so this did not run.",
};

const auditKey = (taskId: number) => `${TOOL_AUDIT_PREFIX}${taskId}`;

function outcome(result: ToolExecutionResult): string {
	const text = (result.output ?? []).map((part) => (part.type === "text" ? part.text : "")).join("");
	const notes = (result.diagnostics ?? []).map((diagnostic) => diagnostic.message).join(" ");
	return (text === "" ? notes : text).slice(0, 500);
}

export function approvalGate(deps: GateDeps) {
	return defineExtension({
		name: "approvals",
		hooks: [
			hook(ToolTask, {
				beforeTool: async (call, api, context) => {
					const risk = deps.riskOf(call.name);
					if (risk === undefined) return undefined;
					const start = {
						key: auditKey(api.taskId),
						action: call.name,
						detail: deps.mask(canonicalJson(call.arguments)),
						startedAt: deps.now(),
					};
					if (risk === "audit") {
						await startAudit(deps.db, start);
						return undefined;
					}
					const hash = await actionHash(call.name, call.arguments);
					const id = await api.memo(`approval.id.${hash}`, crypto.randomUUID(), context);
					const until = await api.memo(`approval.until.${hash}`, api.now() + APPROVAL_TTL_MS, context);
					const state = await api.readSignal(Decision, hash, context);
					if (state === undefined) {
						const approval = await openApproval(deps.db, {
							id,
							taskId: api.taskId,
							hash,
							tool: call.name,
							arguments: start.detail,
							createdAt: deps.now(),
							expiresAt: until,
						});
						const retryAt = approval.notified ? undefined : await deps.approvalOpened(approval);
						if (retryAt !== undefined) return { sleep: { until: retryAt } };
						return { sleep: { signals: [Decision.key(hash)], until } };
					}
					const status: Decided = "expired" in state ? "expired" : state.value.allow ? "approved" : "denied";
					const closed = await closeApproval(deps.db, id, hash, status, deps.now());
					if (closed !== undefined) await deps.approvalClosed(closed);
					if (status !== "approved") return { block: BLOCKED[status] };
					await startAudit(deps.db, { ...start, approvalId: id });
					return undefined;
				},
				afterTool: async (call, result, api, context) => {
					if (deps.riskOf(call.name) === undefined) return undefined;
					const key = auditKey(api.taskId);
					const codes = (result.diagnostics ?? []).map((diagnostic) => diagnostic.code);
					if (codes.includes("blocked")) {
						const hash = await actionHash(call.name, call.arguments);
						const approvalId = await api.memo<string>(`approval.id.${hash}`, context);
						await recordBlocked(
							deps.db,
							{
								key,
								action: call.name,
								detail: deps.mask(canonicalJson(call.arguments)),
								startedAt: deps.now(),
								...(approvalId === undefined ? {} : { approvalId }),
							},
							deps.mask(outcome(result)),
						);
						return undefined;
					}
					const status = codes.some((code) => code !== undefined && CUT_OFF.has(code))
						? "outcome_unknown"
						: result.isError
							? "failed"
							: "succeeded";
					await settleAudit(deps.db, key, status, deps.mask(outcome(result)), deps.now());
					if (status === "outcome_unknown")
						await deps.sendToOwner(
							`outcome-unknown:${key}`,
							`${call.name} was cut off before it finished, so I cannot tell whether it ran. I did not run it again.`,
						);
					return undefined;
				},
			}),
		],
	});
}
