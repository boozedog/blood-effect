import { Effect } from "effect"
import { fetchCounts } from "tools"

export default Effect.gen(function* () {
    const counts = yield* fetchCounts({ day: "monday" })
    const entries = Object.entries(counts)
    let total = 0
    for (const entry of entries) {
        total = total + entry[1]
    }
    return total
})
