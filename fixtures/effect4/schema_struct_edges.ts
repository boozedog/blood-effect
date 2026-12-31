import { Effect, Schema } from "effect"

export default Effect.gen(function* () {
    const S = Schema.Struct({
        "🚀": Schema.String,
        "café": Schema.Int,
        "content-type": Schema.String,
        count: Schema.Int,
        flag: Schema.optional(Schema.Boolean),
        missing: Schema.optional(Schema.Int),
        ratio: Schema.Number,
    })
    const a = Schema.decode(S, "{\"🚀\":\"liftoff\",\"café\":42,\"content-type\":\"json\",\"count\":-9007199254740991,\"ratio\":1.5,\"flag\":true}")
    const b = Schema.decode(S, "{\"🚀\":\"世界\",\"café\":-7,\"content-type\":\"text/plain\",\"count\":9007199254740991,\"ratio\":1.0,\"missing\":5}")
    return { a, b }
})
