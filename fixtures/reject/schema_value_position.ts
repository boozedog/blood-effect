import { Effect, Schema } from "effect"

export default Effect.succeed(Schema.Struct({ name: Schema.String }))
