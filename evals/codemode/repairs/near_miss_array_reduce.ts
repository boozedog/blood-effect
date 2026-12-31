import { Effect } from "effect"
import { fetchScores } from "tools"

export default Effect.gen(function* () {
    const scores = yield* fetchScores({ classId: "c1" })
    let total = 0
    for (const score of scores) {
        total = total + score.value
    }
    return total
})
