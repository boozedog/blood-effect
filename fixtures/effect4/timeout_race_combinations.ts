import { Effect, Ref } from "effect"

export default Effect.gen(function* () {
    const r = yield* Ref.make(0)
    const raced = yield* Effect.race(
        Effect.gen(function* () {
            yield* Effect.sleep(120)
            yield* Ref.update(r, (x) => x + 1)
            return "slow"
        }),
        Effect.gen(function* () {
            yield* Effect.sleep(5)
            yield* Ref.update(r, (x) => x + 10)
            return "fast"
        })
    )
    const timedOut = yield* Effect.catchAll(
        Effect.timeout(Effect.gen(function* () {
            yield* Effect.sleep(120)
            return "late"
        }), 20),
        (e) => Effect.succeed("timeout")
    )
    const fastTimeout = yield* Effect.timeout(
        Effect.race(
            Effect.fail("a"),
            Effect.gen(function* () {
                yield* Effect.sleep(2)
                return "b"
            })
        ),
        100
    )
    const racedWithTimeout = yield* Effect.race(
        Effect.catchAll(
            Effect.timeout(Effect.sleep(120), 20),
            (e) => Effect.succeed("timed-loser")
        ),
        Effect.gen(function* () {
            yield* Effect.sleep(80)
            return "winner"
        })
    )
    yield* Effect.sleep(100)
    const count = yield* Ref.get(r)
    return [raced, timedOut, fastTimeout, racedWithTimeout, count]
})
