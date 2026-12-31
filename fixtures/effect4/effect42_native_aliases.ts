import { Effect, Fiber, Clock } from "effect"

export default Effect.gen(function* () {
    const caught = yield* Effect.catch(
        Effect.fail("boom"),
        (e) => Effect.succeed("caught:" + e)
    )
    const kept = yield* Effect.catch(
        Effect.succeed("ok"),
        (e) => Effect.succeed("no")
    )
    const fiber = yield* Effect.forkChild(Effect.succeed(21))
    const value = yield* Fiber.join(fiber)
    const before = yield* Clock.currentTimeMillis
    yield* Effect.sleep(5)
    const after = yield* Clock.currentTimeMillis
    return [caught, kept, value, before >= 0, after >= before]
})
