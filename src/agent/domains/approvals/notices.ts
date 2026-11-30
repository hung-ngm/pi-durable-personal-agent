import type { SignalResult } from "@earendil-works/pi-durable";
import type { ApprovalCard } from "../../../../shared/contracts";
import type { Db } from "../../core/db";
import type { Inbound } from "../../core/inbound";
import { type Approval, closeApproval, getApproval } from "./approvals";

export const CLOSED_LABEL: Record<Approval["status"], string> = {
	pending: "Waiting for your decision.",
	approved: "Approved.",
	denied: "Denied.",
	expired: "Expired. Nothing ran.",
	cancelled: "Cancelled. Nothing ran.",
};

export type DecideDeps = {
	db: Db;
	now(): number;
	approvalClosed(approval: Approval): Promise<void>;
};

export function card(approval: Approval): ApprovalCard {
	return {
		id: approval.id,
		tool: approval.tool,
		arguments: approval.arguments,
		expiresAt: approval.expiresAt,
	};
}

export async function decide(
	deps: DecideDeps,
	decision: Extract<Inbound, { kind: "decision" }>,
	deliver: (approval: Approval) => Promise<SignalResult>,
): Promise<string> {
	const approval = await getApproval(deps.db, decision.approvalId);
	if (approval === undefined) return "That request no longer exists.";
	if (approval.status !== "pending") return `Already decided: ${CLOSED_LABEL[approval.status]}`;
	const result = await deliver(approval);
	if (result === "closed") return CLOSED_LABEL.expired;
	if (result !== "delivered") return "Already decided.";
	const closed = await closeApproval(
		deps.db,
		approval.id,
		approval.hash,
		decision.allow ? "approved" : "denied",
		deps.now(),
	);
	if (closed !== undefined) await deps.approvalClosed(closed);
	return decision.allow ? CLOSED_LABEL.approved : CLOSED_LABEL.denied;
}
