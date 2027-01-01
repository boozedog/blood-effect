import { Effect, Schema } from "effect"

export default Effect.gen(function* () {
    const S = Schema.Struct({ name: Schema.String })
    const raw = "{\"name\":\"Ada\"}"
    return Schema.decodeUnknownSync(S)(raw)
})
