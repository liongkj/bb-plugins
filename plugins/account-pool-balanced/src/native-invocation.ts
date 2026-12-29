import { z } from 'zod';

export const ownerSchema = z.object({
  pid: z.number().int().min(2).max(2147483647),
  pgid: z.number().int().min(2).max(2147483647),
  boot: z.string().uuid(),
  start: z.string().min(1).max(96),
}).strict().refine(o => o.pid === o.pgid);

const id = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const input = z.object({
  challenge: z.string().uuid(),
  invocationId: z.string().uuid(),
  leaseId: z.string().uuid(),
  sessionId: z.string().uuid(),
  hostId: id, executorId: id, accountId: id,
  kind: z.enum(['task', 'catalog']),
}).strict();
export const nativeInvocation = {
  input,
  output: input.extend({ owner: ownerSchema, phase: z.enum(['running', 'reaped']) }).strict(),
};
export type Probe = (query: z.infer<typeof input>) => Promise<unknown>;
