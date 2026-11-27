/**
 * OpenCode plugin entry for Huawei Cloud CodeArts (snap-access InferHub API,
 * SDK-HMAC-SHA256 signed) — dual-format default export per
 * docs/build/plugins/migrate-v1 ("Support V1 and V2 from one package"):
 *
 *   - V1 hosts call `server()` (hooks: config / provider / auth)
 *   - V2 hosts call `setup(ctx)` (provider / integration transforms,
 *     plus session `http.request` signing / `http.response` / `retry` hooks)
 *   - DSH calls `apply(ctx, config)` (adapter route + settings surface)
 *
 * The V2 host validates `id` + `setup` and ignores unknown fields; the V1
 * host reads `server`; the DSH Loader takes this default object as the plugin
 * because it carries `apply`. `Config` is what gives DSH a settings namespace
 * for the provider card — opencode ignores it.
 */

import type { PluginModule } from "@opencode-ai/plugin";
import { server } from "./v1/index.js";
import { setup } from "./v2/index.js";
import { apply, Config } from "./dsh/index.js";
import type { DshConfig, DshContext } from "./dsh/index.js";
import type { V2Context } from "./v2/types.js";

const mod: PluginModule & {
  setup: (context: V2Context) => Promise<(() => void) | void>;
} & {
  apply: (ctx: DshContext, config?: DshConfig) => Promise<void>;
  inject: readonly string[];
  Config: typeof Config;
} = {
  id: "opencode-codearts-provider",
  server,
  setup,
  apply,
  inject: ["llm"],
  Config,
};

export { Config };
export default mod;
