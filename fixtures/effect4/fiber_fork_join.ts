import { Effect, Fiber } from "effect"

export default Effect.gen(function* () {
    const f = yield* Fiber.fork(Effect.succeed(20))
    const g = yield* Fiber.fork(Effect.gen(function* () {
        const x = yield* Effect.succeed(22)
        return x
    }))
    const a = yield* Fiber.join(f)
    const b = yield* Fiber.join(g)
    return [a, b, a + b]
})
