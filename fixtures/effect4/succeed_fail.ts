import { Effect } from "effect"

export default Effect.gen(function* () {
    const ok = yield* Effect.succeed(21 * 2)
    const caught = yield* Effect.catchAll(
        Effect.fail("boom"),
        (err) => Effect.succeed("caught:" + err)
    )
    return { ok, caught }
})
