import type { ApprovalCard } from "../../../src/channels/web-socket";
import { chat } from "./store";

export function Approval({ approval }: { approval: ApprovalCard }) {
	return (
		<section className="card approval" aria-label="Approval request">
			<p>
				Approve <strong>{approval.tool}</strong>?
			</p>
			<pre>{approval.arguments}</pre>
			<p className="muted">
				New messages wait until you decide. Expires at {new Date(approval.expiresAt).toLocaleTimeString()}.
			</p>
			<div className="actions">
				<button type="button" onClick={() => chat.decide(approval.id, true)}>
					Approve
				</button>
				<button type="button" className="quiet" onClick={() => chat.decide(approval.id, false)}>
					Deny
				</button>
			</div>
		</section>
	);
}
