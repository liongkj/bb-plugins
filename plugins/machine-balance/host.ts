// The bb.host entry: each machine's daemon runs it to report its own load.
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk";
import { hostContract } from "./contract.ts";
import { readHostResources } from "./lib/host-resources.ts";

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    resources: () => readHostResources(),
  },
});
