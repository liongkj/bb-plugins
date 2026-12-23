// The host RPC contract, shared by server.ts (caller) and host.ts (worker).
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const hostResourcesSchema = z.object({
  sampledAt: z.number(),
  cpuUtilization: z.number().min(0).max(1).nullable(),
  cpuCount: z.number().int().min(0),
  availableMemoryBytes: z.number().min(0),
  totalMemoryBytes: z.number().min(0),
});

export const hostContract = defineRpcContract({
  resources: {
    input: z.null(),
    output: hostResourcesSchema,
    experimental_retryable: true,
  },
});
