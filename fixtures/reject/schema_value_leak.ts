import { Effect, Schema } from "effect"

export default Effect.gen(function* () {
    const S = Schema.Struct({ name: Schema.String })
    return S
})
