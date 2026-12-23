// The host RPC contract, shared by server.ts (caller) and host.ts (worker).
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { MEMORY_PRESSURES } from "./lib/balance.ts";
import { boxMeasureSchema } from "./lib/boxes.ts";

export const hostResourcesSchema = z.object({
  sampledAt: z.number(),
  cpuUtilization: z.number().min(0).max(1).nullable(),
  cpuCount: z.number().int().min(0),
  availableMemoryBytes: z.number().min(0),
  totalMemoryBytes: z.number().min(0),
  memoryPressure: z.enum(MEMORY_PRESSURES).nullable(),
  swapUsedBytes: z.number().min(0).nullable(),
  swapTotalBytes: z.number().min(0).nullable(),
  freeDiskBytes: z.number().min(0).nullable(),
});

export const hostContract = defineRpcContract({
  resources: {
    input: z.null(),
    output: hostResourcesSchema,
    experimental_retryable: true,
  },
  measureBox: {
    input: z.object({ path: z.string().min(1) }).strict(),
    output: boxMeasureSchema,
    experimental_retryable: true,
  },
});
