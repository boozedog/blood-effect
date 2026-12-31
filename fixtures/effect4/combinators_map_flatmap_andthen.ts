import { Effect } from "effect"

export default Effect.gen(function* () {
    const a = yield* Effect.map(Effect.succeed(3), (x) => x + 1)
    const b = yield* Effect.flatMap(Effect.succeed(a), (x) => Effect.succeed(x * 2))
    const c = yield* Effect.andThen(Effect.succeed(b), (x) => Effect.succeed(x + 5))
    const d = yield* Effect.andThen(Effect.succeed(c), (x) => Effect.succeed(x + 1))
    return { a, b, c, d }
})
