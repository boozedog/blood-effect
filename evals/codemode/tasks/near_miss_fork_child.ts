import { Effect, Fiber } from "effect"

export default Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.succeed(21))
    const a = yield* Fiber.join(fiber)
    const b = yield* Effect.succeed(21)
    return a + b
})
