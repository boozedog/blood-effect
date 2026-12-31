import { Effect } from "effect"
import { fetchDoc } from "tools"

export default Effect.gen(function* () {
    const doc = yield* fetchDoc({ id: "d-2" })
    return doc.title
})
