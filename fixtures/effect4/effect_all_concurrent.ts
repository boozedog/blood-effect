import { Effect } from "effect"
import { fetchItem } from "tools"

export default Effect.gen(function* () {
    const results = yield* Effect.all(
        [
            fetchItem({ key: "a" }),
            fetchItem({ key: "b" }),
            fetchItem({ key: "c" }),
            fetchItem({ key: "d" }),
        ],
        { concurrency: 2 }
    )
    return results.map((r) => r.key + ":" + r.n)
})
