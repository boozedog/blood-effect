import { Effect, Ref, Schedule } from "effect"

export default Effect.gen(function* () {
    const r = yield* Ref.make(0)
    const sat = yield* Effect.retry(Effect.gen(function* () {
        yield* Ref.update(r, (x) => x + 1)
        const n = yield* Ref.get(r)
        if (n <= 4) {
            return yield* Effect.fail("e" + n)
        }
        return n
    }), Schedule.exponential(9223372036854775807, 1))
    const c1 = yield* Ref.get(r)

    const z = yield* Ref.make(0)
    const zero = yield* Effect.retry(Effect.gen(function* () {
        yield* Ref.update(z, (x) => x + 1)
        const n = yield* Ref.get(z)
        if (n <= 70) {
            return yield* Effect.fail("z" + n)
        }
        return n
    }), Schedule.exponential(0, 0))
    const c2 = yield* Ref.get(z)
    return [sat, c1, zero, c2]
})
