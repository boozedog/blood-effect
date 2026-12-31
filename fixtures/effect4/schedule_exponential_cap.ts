import { Effect, Clock, Ref, Schedule } from "effect"

export default Effect.gen(function* () {
    const r = yield* Ref.make(0)
    const v = yield* Effect.retry(Effect.gen(function* () {
        yield* Ref.update(r, (x) => x + 1)
        const n = yield* Ref.get(r)
        if (n <= 3) {
            return yield* Effect.fail("e" + n)
        }
        return n
    }), Schedule.exponential(10, 25))
    const count = yield* Ref.get(r)
    const now = yield* Clock.now
    return [v, count, now]
})
