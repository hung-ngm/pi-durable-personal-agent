import type { SignalResult } from "@earendil-works/pi-durable";
import type { ApprovalCard } from "../../../../shared/contracts";
import { deliveryOutcome } from "../../../channels/channel";
import { decisionData, type TelegramClient } from "../../../channels/telegram";
import type { Db } from "../../core/db";
import { type Effects, telegramSendStatuses } from "../../core/effects";
import type { Inbound } from "../../core/inbound";
import { MAX_RETRIES } from "../../core/reply";
import { APPROVAL_TTL_MS, type Approval, closeApproval, getApproval, markNotified } from "./approvals";

const CLOSED_LABEL: Record<Approval["status"], string> = {
	pending: "Waiting for your decision.",
	approved: "Approved.",
	denied: "Denied.",
	expired: "Expired. Nothing ran.",
	cancelled: "Cancelled. Nothing ran.",
};

const APPROVAL_CUT = 3000;

export type ApprovalNoticeDeps = {
	db: Db;
	now(): number;
	effects: Effects;
	telegram: TelegramClient;
	mask(text: string): string;
	appUrl: string;
	ownerChat(): Promise<string | null>;
	syncUi(): Promise<void>;
};

function approvalText(approval: Approval): string {
	const args =
		approval.arguments.length > APPROVAL_CUT
			? `${approval.arguments.slice(0, APPROVAL_CUT)} (cut short)`
			: approval.arguments;
	return `${approval.tool}\n${args}`;
}

export function card(approval: Approval): ApprovalCard {
	return {
		id: approval.id,
		tool: approval.tool,
		arguments: approval.arguments,
		expiresAt: approval.expiresAt,
	};
}

export async function approvalOpened(
	deps: ApprovalNoticeDeps,
	approval: Approval,
): Promise<number | undefined> {
	const chatId = await deps.ownerChat();
	let telegram: { chat: string; message: number } | null = null;
	const base = `approval-message:${approval.id}`;
	const tries = await telegramSendStatuses(deps.db, approval.id);
	if (chatId !== null && tries.every((status) => status === "failed")) {
		const minutes = Math.round(APPROVAL_TTL_MS / 60_000);
		const whole = approval.arguments.length <= APPROVAL_CUT;
		const where = whole
			? ""
			: `This request is too long to show here. Read all of it and decide on the web: ${deps.appUrl}\n\n`;
		const sent = await deps.effects.run(
			{
				key: tries.length === 0 ? base : `${base}:${tries.length}`,
				action: "telegram_send",
				detail: `approval request for ${approval.tool}`,
				approvalId: approval.id,
			},
			() =>
				deps.telegram.sendWithButtons(
					chatId,
					`Approve this action?\n\n${deps.mask(approvalText(approval))}\n\n${where}New messages wait until you decide. The request expires in ${minutes} minutes.`,
					whole
						? [
								{ text: "Approve", data: decisionData(approval.id, true) },
								{ text: "Deny", data: decisionData(approval.id, false) },
							]
						: [],
				),
			deliveryOutcome,
		);
		const retryAt =
			sent.ran && sent.value.kind === "retry" ? deps.now() + sent.value.afterSeconds * 1000 : undefined;
		if (retryAt !== undefined && tries.length < MAX_RETRIES && retryAt < approval.expiresAt) {
			await deps.syncUi();
			return retryAt;
		}
		if (sent.ran && sent.value.kind === "sent" && sent.value.messageId !== null)
			telegram = { chat: chatId, message: sent.value.messageId };
	}
	await markNotified(deps.db, approval.id, telegram);
	await deps.syncUi();
	return undefined;
}

export async function approvalClosed(deps: ApprovalNoticeDeps, approval: Approval): Promise<void> {
	await deps.syncUi();
	const { telegramChat, telegramMessage } = approval;
	if (telegramChat === null || telegramMessage === null) return;
	await deps.effects.run(
		{
			key: `approval-close:${approval.id}`,
			action: "telegram_edit",
			detail: `approval ${approval.status} for ${approval.tool}`,
			approvalId: approval.id,
		},
		() =>
			deps.telegram.replaceText(
				telegramChat,
				telegramMessage,
				`${deps.mask(approvalText(approval))}\n\n${CLOSED_LABEL[approval.status]}`,
			),
		deliveryOutcome,
	);
}

export async function decide(
	deps: ApprovalNoticeDeps,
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
	if (closed !== undefined) await approvalClosed(deps, closed);
	return decision.allow ? CLOSED_LABEL.approved : CLOSED_LABEL.denied;
}
