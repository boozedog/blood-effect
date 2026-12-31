import { Effect, Schema } from "effect"

export default Effect.gen(function* () {
    const S = Schema.Struct({ v: Schema.Int })
    const floats = yield* Effect.catchAll(Effect.gen(function* () {
        return Schema.decode(S, "{\"v\":1.0}")
    }), (e) => Effect.succeed("rejected"))
    const exponent = yield* Effect.catchAll(Effect.gen(function* () {
        return Schema.decode(S, "{\"v\":1e2}")
    }), (e) => Effect.succeed("rejected"))
    const extra = yield* Effect.catchAll(Effect.gen(function* () {
        return Schema.decode(S, "{\"v\":1,\"extra\":2}")
    }), (e) => Effect.succeed("rejected"))
    const duplicate = yield* Effect.catchAll(Effect.gen(function* () {
        return Schema.decode(S, "{\"v\":1,\"v\":2}")
    }), (e) => Effect.succeed("rejected"))
    return { floats, exponent, extra, duplicate }
})
