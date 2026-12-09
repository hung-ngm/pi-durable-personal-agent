import type { AuditEntry, AuditStatus } from "@pi-agent/contracts";
import { Badge } from "@web/components/ui/badge";
import { Button } from "@web/components/ui/button";
import { CodeBlock, CodeBlockContent } from "@web/components/ui/code-block";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@web/components/ui/collapsible";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@web/components/ui/table";
import { useBusy } from "@web/lib/busy";
import type { ComponentProps } from "react";
import { EmptyNote } from "./empty";
import { FiveRows } from "./five-rows";

const STATUS = {
	started: { label: "started", variant: "outline" },
	succeeded: { label: "succeeded", variant: "secondary" },
	failed: { label: "failed", variant: "destructive" },
	blocked: { label: "blocked", variant: "outline" },
	outcome_unknown: { label: "outcome unknown", variant: "destructive" },
} as const satisfies Record<AuditStatus, { label: string; variant: ComponentProps<typeof Badge>["variant"] }>;

const full = (row: AuditEntry) =>
	row.outcome === null ? row.detail : `${row.detail}\n\noutcome: ${row.outcome}`;

export function AuditLog({
	rows,
	next,
	onLoadOlder,
}: {
	rows: AuditEntry[];
	next: string | null;
	onLoadOlder: (cursor: string) => Promise<void>;
}) {
	const [busy, run] = useBusy();
	if (rows.length === 0) return <EmptyNote>No risky actions yet.</EmptyNote>;
	return (
		<>
			<FiveRows>
				<Table>
					<TableHeader>
						<TableRow>
							<TableHead>When</TableHead>
							<TableHead>Action</TableHead>
							<TableHead>Status</TableHead>
							<TableHead>Detail</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{rows.map((row) => (
							<TableRow key={row.key} className="align-top">
								<TableCell>{new Date(row.startedAt).toLocaleString()}</TableCell>
								<TableCell>{row.action}</TableCell>
								<TableCell>
									<Badge variant={STATUS[row.status].variant}>{STATUS[row.status].label}</Badge>
								</TableCell>
								<TableCell className="max-w-72 whitespace-normal">
									<Collapsible>
										<CollapsibleTrigger
											render={<Button variant="ghost" size="sm" className="max-w-full font-normal" />}
										>
											<span className="truncate">{row.detail}</span>
										</CollapsibleTrigger>
										<CollapsibleContent>
											<CodeBlock size="sm">
												<CodeBlockContent wrap className="max-h-60">
													{full(row)}
												</CodeBlockContent>
											</CodeBlock>
										</CollapsibleContent>
									</Collapsible>
								</TableCell>
							</TableRow>
						))}
					</TableBody>
				</Table>
			</FiveRows>
			{next !== null && (
				<Button
					variant="outline"
					size="sm"
					className="self-start"
					disabled={busy}
					onClick={() => run(() => onLoadOlder(next))}
				>
					Load older
				</Button>
			)}
		</>
	);
}
