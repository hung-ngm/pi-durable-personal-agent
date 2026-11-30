import { decisionData, type TelegramClient } from "../../channels/telegram/client";
import { deliveryOutcome } from "../../channels/telegram/types";
import type { Db } from "../core/db";
import { type Effects, telegramSendStatuses } from "../core/effects";
import { MAX_RETRIES, type SendOutcome } from "../core/reply";
import { APPROVAL_TTL_MS, type Approval, markNotified } from "../domains/approvals/approvals";
import { CLOSED_LABEL } from "../domains/approvals/notices";

const APPROVAL_CUT = 3000;

function approvalText(approval: Approval): string {
	const args =
		approval.arguments.length > APPROVAL_CUT
			? `${approval.arguments.slice(0, APPROVAL_CUT)} (cut short)`
			: approval.arguments;
	return `${approval.tool}\n${args}`;
}

export type OutboxDeps = {
	db: Db;
	now(): number;
	effects: Effects;
	telegram: TelegramClient;
	mask(text: string): string;
	appUrl: string;
	ownerChat(): Promise<string | null>;
	syncUi(): Promise<void>;
};

export function ownerOutbox(deps: OutboxDeps) {
	return {
		sendToOwner: (key: string, text: string) => sendToOwner(deps, key, text),
		approvalOpened: (approval: Approval) => approvalOpened(deps, approval),
		approvalClosed: (approval: Approval) => approvalClosed(deps, approval),
	};
}

async function sendToOwner(deps: OutboxDeps, key: string, text: string): Promise<SendOutcome> {
	const chatId = await deps.ownerChat();
	if (chatId === null) return { kind: "not_sent", reason: "telegram_not_linked" };
	const telegram = deps.telegram.channel;
	const chunks = telegram.chunk(deps.mask(text));
	for (const [index, chunk] of chunks.entries()) {
		const part = chunks.length === 1 ? "" : `part ${index + 1} of ${chunks.length}: `;
		const effect = await deps.effects.run(
			{
				key: index === 0 ? key : `${key}:${index}`,
				action: "telegram_send",
				detail: `${part}message to the owner`,
			},
			() => telegram.send(chatId, chunk),
			deliveryOutcome,
		);
		if (!effect.ran) {
			if (effect.status === "succeeded") continue;
			return { kind: "not_sent", reason: `${part}the send was already ${effect.status}` };
		}
		const result = effect.value;
		if (result.kind === "sent") continue;
		if (result.kind === "retry")
			return {
				kind: "not_sent",
				reason: `${part}Telegram is rate limiting; try again in ${result.afterSeconds} s`,
			};
		return { kind: "not_sent", reason: `${part}${result.detail}` };
	}
	return { kind: "sent" };
}

async function approvalOpened(deps: OutboxDeps, approval: Approval): Promise<number | undefined> {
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

async function approvalClosed(deps: OutboxDeps, approval: Approval): Promise<void> {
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
