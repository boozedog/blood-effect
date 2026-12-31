import { Effect } from "effect"
import { fetchScores } from "tools"

export default Effect.gen(function* () {
    const scores = yield* fetchScores({ classId: "c1" })
    const total = scores.reduce((sum, score) => sum + score.value, 0)
    return total
})
