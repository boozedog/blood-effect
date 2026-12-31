import { Effect } from "effect"

export default Effect.gen(function* () {
    const raced = yield* Effect.race(Effect.sleep(100), Effect.succeed("fast"))
    const timedOut = yield* Effect.catchAll(
        Effect.timeout(Effect.sleep(50), 10),
        (e) => Effect.succeed("timeout")
    )
    const ok = yield* Effect.timeout(Effect.succeed("quick"), 50)
    return [raced, timedOut, ok]
})
