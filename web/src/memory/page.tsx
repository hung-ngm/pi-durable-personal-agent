import { useState } from "react";
import type { Reply } from "../lib/http";
import { useQuery } from "../lib/store";
import { Page, PageSection } from "../shell/page";
import { PersonalInfoForm } from "./personal-info";
import { ProfileList } from "./profile";
import { RoutineList } from "./routines";
import type { Done, MemoryData } from "./types";
import { WorkstreamList } from "./workstreams";

export function MemorySections({ data, onChanged }: { data: MemoryData; onChanged: Done }) {
	return (
		<>
			<PageSection title="Personal Info">
				<PersonalInfoForm info={data.personalInfo} onSaved={onChanged} />
			</PageSection>
			<PageSection title={`Profile (${data.profile.length} of 100)`}>
				<ProfileList facts={data.profile} onChanged={onChanged} />
			</PageSection>
			<PageSection title={`Workstreams (${data.workstreams.length} of 100)`}>
				<WorkstreamList workstreams={data.workstreams} onChanged={onChanged} />
			</PageSection>
			<PageSection title="Routines">
				<RoutineList routines={data.routines} />
			</PageSection>
		</>
	);
}

export function MemoryPage() {
	const [data, memory] = useQuery<MemoryData>("/api/memory", { pollMs: 5000 });
	const [error, setError] = useState<string>();

	const changed = async (reply: Reply<unknown>) => {
		setError(reply.ok ? undefined : (reply.error ?? `Request failed (${reply.status})`));
		await memory.refresh();
	};

	return (
		<Page error={error}>{data !== undefined && <MemorySections data={data} onChanged={changed} />}</Page>
	);
}
