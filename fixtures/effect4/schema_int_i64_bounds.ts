import { Effect, Schema } from "effect"

export default Effect.gen(function* () {
    const S = Schema.Struct({ hi: Schema.Int, lo: Schema.Int })
    const bounds = yield* Effect.catchAll(Effect.gen(function* () {
        const v = Schema.decode(S, "{\"hi\":9223372036854775807,\"lo\":-9223372036854775808}")
        return `${v.hi}|${v.lo}`
    }), (e) => Effect.succeed("rejected"))
    const overflow = yield* Effect.catchAll(Effect.gen(function* () {
        return Schema.decode(S, "{\"hi\":9223372036854775808,\"lo\":0}")
    }), (e) => Effect.succeed("rejected"))
    return [bounds, overflow]
})
