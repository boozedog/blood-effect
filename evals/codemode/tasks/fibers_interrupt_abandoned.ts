import { Effect, Fiber } from "effect"
import { startAudit, fetchSummary } from "tools"

export default Effect.gen(function* () {
    const audit = yield* Fiber.fork(startAudit({ scope: "all" }))
    const summary = yield* Fiber.fork(fetchSummary({ scope: "all" }))
    const result = yield* Fiber.join(summary)
    yield* Fiber.interrupt(audit)
    return { result, status: "audit-cancelled" }
})
