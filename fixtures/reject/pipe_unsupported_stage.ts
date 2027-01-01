import { Effect, pipe } from "effect"

export default Effect.gen(function* () {
    return yield* pipe(Effect.succeed(1), fn)
})
