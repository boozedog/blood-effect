import { Effect } from "effect"
import { fetchSteps } from "tools"

export default Effect.gen(function* () {
    const steps = yield* fetchSteps({ flow: "f1" })
    let i = 0
    let total = 0
    while (i < steps.length) {
        total = total + steps[i].weight
        i = i + 1
    }
    return total
})
