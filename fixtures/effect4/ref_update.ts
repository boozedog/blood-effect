import { Effect, Ref } from "effect"

export default Effect.gen(function* () {
    const r = yield* Ref.make(1)
    const a = yield* Ref.get(r)
    yield* Ref.set(r, 10)
    const b = yield* Ref.update(r, (old) => old + 5)
    const c = yield* Ref.get(r)
    const d = yield* Ref.update(r, (old) => {
        return old * 2
    })
    return [a, b, c, d]
})
