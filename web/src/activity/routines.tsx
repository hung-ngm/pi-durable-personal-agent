import type { Routine } from "@pi-agent/contracts";
import { Badge } from "@web/components/ui/badge";
import { Item, ItemContent, ItemDescription, ItemGroup, ItemTitle } from "@web/components/ui/item";
import { statusVariant } from "../memory/workstreams";
import { EmptyNote } from "./empty";
import { FiveRows } from "./five-rows";

const when = (at: number | null) => (at === null ? "no next run" : new Date(at).toLocaleString());

export function RoutineList({ routines }: { routines: Routine[] }) {
	if (routines.length === 0) return <EmptyNote>Ask the agent for a reminder or a routine.</EmptyNote>;
	return (
		<FiveRows>
			<ItemGroup>
				{routines.map((routine) => (
					<Item key={routine.id} variant="outline" role="listitem">
						<ItemContent className="min-w-0">
							<ItemTitle className="line-clamp-none">
								{routine.title}
								<Badge variant={statusVariant(routine.status)}>{routine.status}</Badge>
							</ItemTitle>
							<ItemDescription className="line-clamp-none whitespace-pre-wrap">
								{routine.instruction}
							</ItemDescription>
							<ItemDescription>
								{when(routine.nextRunAt)}
								{routine.failures > 0 && ` · ${routine.failures} failed in a row`}
							</ItemDescription>
						</ItemContent>
					</Item>
				))}
			</ItemGroup>
		</FiveRows>
	);
}
