import type { BrowserTaskSummary } from "@pi-agent/contracts";
import { Badge } from "@web/components/ui/badge";
import { Item, ItemContent, ItemDescription, ItemGroup, ItemTitle } from "@web/components/ui/item";
import type { ComponentProps } from "react";
import { EmptyNote } from "./empty";
import { FiveRows } from "./five-rows";

const VARIANT = {
	running: "default",
	success: "secondary",
	failure: "destructive",
	error: "destructive",
	cancelled: "outline",
} as const satisfies Record<BrowserTaskSummary["status"], ComponentProps<typeof Badge>["variant"]>;

export function BrowserTaskList({ tasks }: { tasks: BrowserTaskSummary[] }) {
	if (tasks.length === 0) return <EmptyNote>No browser tasks yet.</EmptyNote>;
	return (
		<FiveRows>
			<ItemGroup>
				{tasks.map((task) => (
					<Item key={task.id} variant="outline" role="listitem">
						<ItemContent className="min-w-0">
							<ItemTitle className="line-clamp-none">
								{task.title}
								<Badge variant={VARIANT[task.status]}>{task.status}</Badge>
							</ItemTitle>
							<ItemDescription>
								{new Date(task.startedAt).toLocaleString()}
								{task.domains.length > 0 && ` · ${task.domains.join(", ")}`}
							</ItemDescription>
							{task.message !== null && (
								<ItemDescription className="line-clamp-none whitespace-pre-wrap">
									{task.message}
								</ItemDescription>
							)}
						</ItemContent>
					</Item>
				))}
			</ItemGroup>
		</FiveRows>
	);
}
