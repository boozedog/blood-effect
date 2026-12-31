import { Effect } from "effect"
import { fetchChunk } from "tools"

export default Effect.gen(function* () {
    const result = yield* Effect.catchAll(
        Effect.all(
            [
                fetchChunk({ chunk: "a" }),
                fetchChunk({ chunk: "b" }),
                fetchChunk({ chunk: "c" }),
            ],
            { concurrency: 2 }
        ),
        (e) => Effect.succeed({ recovered: true, reason: e, chunks: [] })
    )
    if (result.recovered === true) {
        return result
    }
    return { recovered: false, reason: "", chunks: result }
})
