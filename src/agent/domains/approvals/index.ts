import type { GateDeps } from "./gate";
import type { DecideDeps } from "./notices";

export {
	APPROVAL_TTL_MS,
	type Approval,
	cancelConversationApprovals,
	markNotified,
	pendingApprovals,
} from "./approvals";
export { approvalsExtension, Decision } from "./gate";
export { CLOSED_LABEL, card, decide } from "./notices";

export type ApprovalsDeps = Omit<GateDeps, "mask" | "riskOf"> & DecideDeps;
