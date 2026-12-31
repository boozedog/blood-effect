import { Effect } from "effect"

export default Effect.flatMap(Effect.succeed(1), (x) => {
    return
    yield* Effect.succeed(x)
})
