import { Button } from "@web/components/ui/button";
import { CodeBlock, CodeBlockContent } from "@web/components/ui/code-block";
import {
	Item,
	ItemActions,
	ItemContent,
	ItemDescription,
	ItemMedia,
	ItemTitle,
} from "@web/components/ui/item";
import { ShieldAlertIcon } from "lucide-react";
import type { ApprovalCard } from "../../../shared/contracts";
import { chat } from "./store";

export function Approval({ approval }: { approval: ApprovalCard }) {
	return (
		<Item variant="outline" render={<section aria-label="Approval request" />}>
			<ItemMedia variant="icon">
				<ShieldAlertIcon />
			</ItemMedia>
			<ItemContent className="min-w-0">
				<ItemTitle>
					<span>
						Approve <strong>{approval.tool}</strong>?
					</span>
				</ItemTitle>
				<CodeBlock size="sm">
					<CodeBlockContent wrap className="max-h-60">
						{approval.arguments}
					</CodeBlockContent>
				</CodeBlock>
				<ItemDescription>
					New messages wait until you decide. Expires at {new Date(approval.expiresAt).toLocaleTimeString()}.
				</ItemDescription>
			</ItemContent>
			<ItemActions className="basis-full justify-end">
				<Button size="sm" variant="outline" onClick={() => chat.decide(approval.id, false)}>
					Deny
				</Button>
				<Button size="sm" onClick={() => chat.decide(approval.id, true)}>
					Approve
				</Button>
			</ItemActions>
		</Item>
	);
}
