import { Effect, Schema } from "effect"
import { search } from "tools"

export default Effect.gen(function* () {
    const User = Schema.Struct({
        name: Schema.String,
        age: Schema.Int,
        score: Schema.Number,
        active: Schema.Boolean,
        tag: Schema.optional(Schema.String),
    })
    const raw = yield* search("user")
    return Schema.decode(User, raw)
})
