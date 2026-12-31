import { Effect } from "effect"
import { fetchSteps } from "tools"

export default Effect.gen(function* () {
    const steps = yield* fetchSteps({ flow: "f1" })
    let total = 0
    for (const step of steps) {
        total = total + step.weight
    }
    return total
})
