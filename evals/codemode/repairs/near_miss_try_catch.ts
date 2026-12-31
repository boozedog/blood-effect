import { Effect } from "effect"
import { fetchDoc } from "tools"

export default Effect.gen(function* () {
    const doc = yield* Effect.catchAll(
        fetchDoc({ id: "d-1" }),
        (e) => Effect.succeed({ title: "missing" })
    )
    return doc.title
})
