import { Effect, Schedule } from "effect"

export default Effect.gen(function* () {
    const invalidValue = yield* Effect.catchAll(
        Effect.retry(Effect.succeed(42), 42),
        (e) => Effect.succeed("caught")
    )
    const negativeRecurs = yield* Effect.catchAll(
        Effect.retry(Effect.succeed(43), Schedule.recurs(-1)),
        (e) => Effect.succeed("caught")
    )
    const nonFinite = yield* Effect.catchAll(
        Effect.retry(Effect.succeed(44), Schedule.exponential(10, 0 / 0)),
        (e) => Effect.succeed("caught")
    )
    return [invalidValue, negativeRecurs, nonFinite]
})
