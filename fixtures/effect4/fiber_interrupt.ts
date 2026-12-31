import { Effect, Fiber } from "effect"
import { slow } from "tools"

export default Effect.gen(function* () {
    const a = yield* Fiber.fork(slow("x"))
    const b = yield* Fiber.fork(Effect.succeed(1))
    const joined = yield* Fiber.join(b)
    yield* Fiber.interrupt(a)
    return "cancelled:" + joined
})
