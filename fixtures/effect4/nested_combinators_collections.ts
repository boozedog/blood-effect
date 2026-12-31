import { Effect } from "effect"

export default Effect.gen(function* () {
    const all = yield* Effect.all([
        Effect.map(Effect.succeed(2), (x) => x + 1),
        Effect.flatMap(Effect.succeed(3), (x) => Effect.succeed(x * 2)),
        Effect.andThen(Effect.succeed(4), (x) => Effect.succeed(x + 10)),
        Effect.catchAll(Effect.fail("boom"), (e) => Effect.succeed("caught:" + e)),
        Effect.orElse(Effect.fail("x"), () => Effect.succeed(99)),
        Effect.gen(function* () {
            const a = yield* Effect.map(Effect.succeed(5), (x) => x + 1)
            const b = yield* Effect.flatMap(Effect.succeed(a), (x) => Effect.succeed(x * 3))
            return yield* Effect.catchAll(
                Effect.fail("inner"),
                (e) => Effect.succeed(b + "/" + e)
            )
        }),
    ], { concurrency: 2 })
    const each = yield* Effect.forEach([1, 2, 3], (n) => Effect.gen(function* () {
        const a = yield* Effect.map(Effect.succeed(n), (x) => x * 10)
        const b = yield* Effect.flatMap(Effect.succeed(a), (x) => Effect.succeed(x + 1))
        const c = yield* Effect.andThen(Effect.succeed(b), (x) => Effect.succeed(x + 2))
        return yield* Effect.orElse(
            Effect.catchAll(Effect.fail("e" + n), (e) => Effect.succeed(c + ":" + e)),
            () => Effect.succeed("wrong")
        )
    }), { concurrency: 2 })
    return { all, each }
})
