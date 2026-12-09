import type { Activity, ApprovalCard, AuditPage } from "@pi-agent/contracts";
import { ItemGroup } from "@web/components/ui/item";
import { useState } from "react";
import { Approval } from "../chat/approval";
import { chat } from "../chat/store";
import { type ActionReply, loadAudit, type OnReply, useActivity } from "../lib/api";
import { useStore } from "../lib/store";
import { Page, PageSection } from "../shell/page";
import { AuditLog } from "./audit";
import { BrowserTaskList } from "./browser-tasks";
import { EmptyNote } from "./empty";
import { FiveRows } from "./five-rows";
import { RoutineList } from "./routines";
import { SandboxLists } from "./sandbox";

export function ActivitySections({
	data,
	approvals,
	older,
	onLoadOlder,
	onChanged,
}: {
	data: Activity;
	approvals: ApprovalCard[];
	older: AuditPage | null;
	onLoadOlder: (cursor: string) => Promise<void>;
	onChanged: OnReply;
}) {
	const head = new Set(data.audit.rows.map((row) => row.key));
	const audit = [...data.audit.rows, ...(older?.rows ?? []).filter((row) => !head.has(row.key))];
	return (
		<>
			<PageSection title="Pending approvals">
				{approvals.length === 0 ? (
					<EmptyNote>Nothing waits for your approval.</EmptyNote>
				) : (
					<FiveRows>
						<ItemGroup>
							{approvals.map((approval) => (
								<Approval key={approval.id} approval={approval} />
							))}
						</ItemGroup>
					</FiveRows>
				)}
			</PageSection>
			<PageSection title="Routines">
				<RoutineList routines={data.routines} />
			</PageSection>
			<PageSection title="Browser tasks">
				<BrowserTaskList tasks={data.browserTasks} />
			</PageSection>
			<PageSection title="Sandbox">
				<SandboxLists sandbox={data.sandbox} onChanged={onChanged} />
			</PageSection>
			<PageSection title="Audit log">
				<AuditLog rows={audit} next={(older ?? data.audit).next} onLoadOlder={onLoadOlder} />
			</PageSection>
		</>
	);
}

export function ActivityPage() {
	const [data, activity] = useActivity();
	const { approvals } = useStore(chat);
	const [error, setError] = useState<string>();
	const [older, setOlder] = useState<AuditPage | null>(null);

	const changed = async (reply: ActionReply) => {
		setError(reply.ok ? undefined : reply.error);
		await activity.refresh();
	};

	const loadOlder = async (cursor: string) => {
		const reply = await loadAudit(cursor);
		if (!reply.ok) return setError(reply.error);
		setError(undefined);
		setOlder((before) => ({ rows: [...(before?.rows ?? []), ...reply.body.rows], next: reply.body.next }));
	};

	return (
		<Page error={error}>
			{data !== undefined && (
				<ActivitySections
					data={data}
					approvals={approvals}
					older={older}
					onLoadOlder={loadOlder}
					onChanged={changed}
				/>
			)}
		</Page>
	);
}
