import type { DomainExtension } from "#agent/core/extension";
import { untrusted } from "#agent/core/untrusted";
import { personalInfoSection, profileSection, workstreamsSection } from "./recall";
import { type MemoryDeps, memoryTools } from "./tools";

export { parsePersonalInfo, updatePersonalInfo } from "./personal-info";
export { addFact, type FactResult, forgetFact, parseFact, replaceFact } from "./profile";
export { readMemory } from "./recall";
export type { MemoryDeps } from "./tools";
export {
	forgetWorkstream,
	parseWorkstreamSave,
	type SaveWorkstreamInput,
	type SaveWorkstreamResult,
	saveWorkstream,
} from "./workstreams";

export function memoryExtension(deps: MemoryDeps): DomainExtension {
	return {
		name: "memory",
		tools: memoryTools(deps),
		sections: {
			personal_info: () => personalInfoSection(deps.db),
			profile: () => profileSection(deps.db),
			workstreams: () => workstreamsSection(deps.db, (text) => untrusted("memory", text)),
		},
	};
}
