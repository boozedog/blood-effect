import { Effect, Ref, Schedule } from "effect"

export default Effect.gen(function* () {
    const r = yield* Ref.make(0)
    yield* Effect.repeat(Effect.retry(Effect.gen(function* () {
        yield* Ref.update(r, (x) => x + 1)
        const n = yield* Ref.get(r)
        if (n % 2 === 1) {
            return yield* Effect.fail("odd" + n)
        }
        return n
    }), Schedule.recurs(1)), Schedule.recurs(2))
    const count = yield* Ref.get(r)
    return count
})
