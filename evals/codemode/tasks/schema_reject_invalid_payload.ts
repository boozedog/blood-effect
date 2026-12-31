import { Effect, Schema } from "effect"
import { fetchRecord } from "tools"

export default Effect.gen(function* () {
    const Row = Schema.Struct({
        id: Schema.String,
        score: Schema.Int,
        note: Schema.optional(Schema.String),
    })
    const goodRaw = yield* fetchRecord({ id: "good" })
    const good = Schema.decode(Row, goodRaw)
    const badRaw = yield* fetchRecord({ id: "bad" })
    const fallback = yield* Effect.catchAll(
        Effect.gen(function* () {
            const bad = Schema.decode(Row, badRaw)
            return `accepted:${bad.id}`
        }),
        (e) => Effect.succeed("rejected-invalid-schema")
    )
    let note = "none"
    if (good.note !== undefined) {
        note = good.note
    }
    return { id: good.id, score: good.score, note, fallback }
})
