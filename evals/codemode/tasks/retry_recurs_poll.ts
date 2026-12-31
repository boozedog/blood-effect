import { Effect, Schedule } from "effect"
import { pollJob } from "tools"

export default Effect.gen(function* () {
    const job = yield* Effect.retry(
        pollJob({ jobId: "j1" }),
        Schedule.recurs(4)
    )
    return { id: job.jobId, state: job.state }
})
