import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { windows } from "./usage.ts";

const metric = z.number().nullable();
const status = z.object({
  activeAccounts: z.record(z.string(), z.string().nullable()),
  accounts: z.array(
    z.object({
      id: z.string(),
      label: z.string().nullable(),
      email: z.string().nullable(),
      enabled: z.boolean(),
      provider: z.string(),
      status: z.string(),
      inFlight: z.number(),
      fiveHourUtilization: metric,
      sevenDayUtilization: metric,
      fiveHourResetAt: metric,
      sevenDayResetAt: metric,
      limitWindows: z.array(
        z.object({
          windowMinutes: metric,
          utilization: metric,
          resetAt: metric,
        }),
      ),
    }),
  ),
});
const account = z.object({
  id: z.string(),
  name: z.string(),
  provider: z.string(),
  state: z.string(),
  active: z.boolean(),
  busy: z.boolean(),
  windows: z.array(
    z.object({ minutes: z.number(), used: z.number(), reset: metric }),
  ),
});
export type Account = z.infer<typeof account>;
export const contract = defineRpcContract({
  snapshot: {
    input: z.null(),
    output: z.array(account),
    experimental_description:
      "Enabled OXI pool accounts and their session and weekly quotas.",
  },
});
export default function plugin(bb: BbPluginApi) {
  bb.rpc.register(
    contract,
    {
      async snapshot() {
        const data = await bb.sdk.plugins.callRpc({
          pluginId: "account-pool-balanced",
          method: "status.get",
          input: null,
          outputSchema: status,
        });
        return data.accounts
          .filter((a) => a.enabled)
          .map((a) => ({
            id: a.id,
            name: a.label || a.email || a.provider,
            provider: a.provider,
            state: a.status,
            active: data.activeAccounts[a.provider] === a.id,
            busy: a.inFlight > 0,
            windows: windows(a),
          }));
      },
    },
    { experimental_discoverable: true },
  );
}
