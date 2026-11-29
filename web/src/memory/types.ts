import type { Memory, Routine } from "../../../shared/contracts";
import type { Reply } from "../lib/http";

export type MemoryData = Memory & { routines: Routine[] };

export type Done = (reply: Reply<unknown>) => void | Promise<void>;
