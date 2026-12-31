import { Effect } from "effect"

export default Effect.gen(function* () {
    const base = yield* Effect.succeed(3)
    const scaled = yield* Effect.map(Effect.succeed(base), (x) => x * 4)
    return scaled
})
