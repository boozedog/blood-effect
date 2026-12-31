import { Effect } from "effect"
import { fetchItems } from "tools"

export default Effect.gen(function* () {
    const items = yield* fetchItems({ batch: "b1" })
    const names = []
    for (const item of items) {
        names.push(item.name)
    }
    return names
})
