import { Effect, Clock, Schedule } from "effect"
import { saveRecord } from "tools"

export default Effect.gen(function* () {
    const started = yield* Clock.now
    const saved = yield* Effect.retry(
        saveRecord({ id: "rec-7" }),
        Schedule.spaced(25)
    )
    const finished = yield* Clock.now
    return { saved, elapsed: finished - started }
})
