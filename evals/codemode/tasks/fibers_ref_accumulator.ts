import { Effect, Ref } from "effect"
import { fetchItem } from "tools"

export default Effect.gen(function* () {
    const total = yield* Ref.make(0)
    const ids = ["a", "b", "c", "d"]
    const items = yield* Effect.forEach(
        ids,
        (id) => Effect.gen(function* () {
            const item = yield* fetchItem({ id })
            yield* Ref.update(total, (sum) => sum + item.amount)
            return item
        }),
        { concurrency: 2 }
    )
    const sum = yield* Ref.get(total)
    const names = items.map((item) => item.id)
    return { sum, names }
})
