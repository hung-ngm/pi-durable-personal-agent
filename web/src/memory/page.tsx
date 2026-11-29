import { useState } from "react";
import { MAX_FACTS, MAX_WORKSTREAMS, type MemoryResponse } from "../../../shared/contracts";
import type { ActionReply, OnReply } from "../lib/http";
import { useQuery } from "../lib/store";
import { Page, PageSection } from "../shell/page";
import { PersonalInfoForm } from "./personal-info";
import { ProfileList } from "./profile";
import { RoutineList } from "./routines";
import { WorkstreamList } from "./workstreams";

export function MemorySections({ data, onChanged }: { data: MemoryResponse; onChanged: OnReply }) {
	return (
		<>
			<PageSection title="Personal Info">
				<PersonalInfoForm info={data.personalInfo} onSaved={onChanged} />
			</PageSection>
			<PageSection title={`Profile (${data.profile.length} of ${MAX_FACTS})`}>
				<ProfileList facts={data.profile} onChanged={onChanged} />
			</PageSection>
			<PageSection title={`Workstreams (${data.workstreams.length} of ${MAX_WORKSTREAMS})`}>
				<WorkstreamList workstreams={data.workstreams} onChanged={onChanged} />
			</PageSection>
			<PageSection title="Routines">
				<RoutineList routines={data.routines} />
			</PageSection>
		</>
	);
}

export function MemoryPage() {
	const [data, memory] = useQuery<MemoryResponse>("/api/memory", { pollMs: 5000 });
	const [error, setError] = useState<string>();

	const changed = async (reply: ActionReply) => {
		setError(reply.ok ? undefined : reply.error);
		await memory.refresh();
	};

	return (
		<Page error={error}>{data !== undefined && <MemorySections data={data} onChanged={changed} />}</Page>
	);
}
