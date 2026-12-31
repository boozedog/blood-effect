import { Effect, Clock, Schedule } from "effect"
import { flakyWrite } from "tools"

export default Effect.gen(function* () {
    const started = yield* Clock.now
    const writes = yield* Effect.retry(
        flakyWrite({ id: "w1" }),
        Schedule.exponential(5, 15)
    )
    const wroteAt = yield* Clock.now
    const fallback = yield* Effect.catchAll(
        Effect.timeout(Effect.sleep(30), 10),
        (e) => Effect.succeed("timed-out")
    )
    const timeoutAt = yield* Clock.now
    return {
        writes,
        elapsed: wroteAt - started,
        fallback,
        timeoutElapsed: timeoutAt - wroteAt,
    }
})
