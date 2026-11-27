import type { Memory } from "../../../src/agent/memory/recall";
import type { Routine } from "../../../src/agent/routines/routines";
import type { Reply } from "../lib/http";

export type MemoryData = Memory & { routines: Routine[] };

export type Done = (reply: Reply<unknown>) => void;
