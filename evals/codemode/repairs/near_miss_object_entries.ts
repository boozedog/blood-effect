import { Effect } from "effect"
import { fetchCounts } from "tools"

export default Effect.gen(function* () {
    const counts = yield* fetchCounts({ day: "monday" })
    let total = 0
    for (const value of [counts.alerts, counts.errors, counts.warnings]) {
        total = total + value
    }
    return total
})
