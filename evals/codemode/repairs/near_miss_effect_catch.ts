import { Effect } from "effect"
import { lookup } from "tools"

export default Effect.catchAll(
    lookup({ id: "missing" }),
    (e) => Effect.succeed("fallback:" + e)
)
