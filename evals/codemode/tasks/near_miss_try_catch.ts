import { Effect } from "effect"
import { fetchDoc } from "tools"

export default Effect.gen(function* () {
    try {
        const doc = yield* fetchDoc({ id: "d-1" })
        return doc.title
    } catch (e) {
        return "missing"
    }
})
