import { Effect } from "effect"
import { fetchItem } from "tools"

export default Effect.catchAll(
    Effect.all([
        fetchItem({ key: "a" }),
        fetchItem({ key: "b" }),
        fetchItem({ key: "c" }),
    ]),
    (e) => Effect.succeed("caught:" + e)
)
