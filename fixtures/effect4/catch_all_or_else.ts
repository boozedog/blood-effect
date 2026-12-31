import { Effect } from "effect"

export default Effect.gen(function* () {
    const failed = yield* Effect.catchAll(
        Effect.fail("boom"),
        (e) => Effect.succeed("caught:" + e)
    )
    const success = yield* Effect.catchAll(
        Effect.succeed("ok"),
        (e) => Effect.succeed("no")
    )
    const fallback = yield* Effect.orElse(
        Effect.fail("x"),
        () => Effect.succeed(5)
    )
    const kept = yield* Effect.orElse(
        Effect.succeed(4),
        () => Effect.fail("wrong")
    )
    return [failed, success, fallback, kept]
})
