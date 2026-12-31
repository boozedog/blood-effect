import { Effect } from "effect"
import { fetchItem } from "tools"

export default Effect.gen(function* () {
    const keys = ["a", "b", "c", "d"]
    const results = yield* Effect.forEach(
        keys,
        (k) => fetchItem({ key: k }),
        { concurrency: 2 }
    )
    const items = results.filter((r) => r.n > 0).map((r) => r.key + ":" + r.n)
    return { count: items.length, items }
})
