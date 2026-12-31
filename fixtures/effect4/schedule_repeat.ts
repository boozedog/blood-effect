import { Effect, Ref, Schedule } from "effect"

export default Effect.gen(function* () {
    const r = yield* Ref.make(0)
    const v = yield* Effect.repeat(Effect.gen(function* () {
        const n = yield* Ref.update(r, (x) => x + 1)
        return n
    }), Schedule.recurs(2))
    const count = yield* Ref.get(r)
    return [v, count]
})
