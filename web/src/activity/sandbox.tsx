import type { Activity, SandboxHost } from "@pi-agent/contracts";
import { Badge } from "@web/components/ui/badge";
import { Button } from "@web/components/ui/button";
import {
	Item,
	ItemActions,
	ItemContent,
	ItemDescription,
	ItemGroup,
	ItemTitle,
} from "@web/components/ui/item";
import { type OnReply, removeSandboxHost } from "@web/lib/api";
import { useBusy } from "@web/lib/busy";
import type { ReactNode } from "react";
import { EmptyNote } from "./empty";
import { FiveRows } from "./five-rows";

const at = (time: number) => new Date(time).toLocaleString();

function Group({ title, empty, children }: { title: string; empty: string; children: ReactNode[] }) {
	return (
		<div className="flex flex-col gap-2">
			<h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
			{children.length === 0 ? (
				<EmptyNote>{empty}</EmptyNote>
			) : (
				<FiveRows>
					<ItemGroup>{children}</ItemGroup>
				</FiveRows>
			)}
		</div>
	);
}

function HostRow({ host, onChanged }: { host: SandboxHost; onChanged: OnReply }) {
	const [busy, run] = useBusy();
	return (
		<Item variant="outline" size="sm" role="listitem">
			<ItemContent className="min-w-0">
				<ItemTitle>{host.host}</ItemTitle>
				<ItemDescription>Approved {at(host.approvedAt)}</ItemDescription>
			</ItemContent>
			<ItemActions>
				<Button
					variant="ghost"
					size="sm"
					disabled={busy}
					onClick={() => run(async () => onChanged(await removeSandboxHost(host.host)))}
				>
					Remove
				</Button>
			</ItemActions>
		</Item>
	);
}

export function SandboxLists({ sandbox, onChanged }: { sandbox: Activity["sandbox"]; onChanged: OnReply }) {
	return (
		<>
			<Group title="Sessions" empty="No sandbox sessions yet.">
				{sandbox.sessions.map((session) => (
					<Item key={session.id} variant="outline" size="sm" role="listitem">
						<ItemContent className="min-w-0">
							<ItemTitle>
								Started {at(session.startedAt)}
								<Badge variant={session.endedAt === null ? "default" : "outline"}>
									{session.endedAt === null ? "open" : "closed"}
								</Badge>
							</ItemTitle>
							{session.endedAt !== null && <ItemDescription>Closed {at(session.endedAt)}</ItemDescription>}
						</ItemContent>
					</Item>
				))}
			</Group>
			<Group title="Hosts" empty="The sandbox may reach no extra hosts.">
				{sandbox.hosts.map((host) => (
					<HostRow key={host.host} host={host} onChanged={onChanged} />
				))}
			</Group>
			<Group title="Ports" empty="No ports exposed.">
				{sandbox.ports.map((port) => (
					<Item key={port.port} variant="outline" size="sm" role="listitem">
						<ItemContent className="min-w-0">
							<ItemTitle>Port {port.port}</ItemTitle>
							<ItemDescription>Exposed {at(port.createdAt)}</ItemDescription>
						</ItemContent>
					</Item>
				))}
			</Group>
		</>
	);
}
