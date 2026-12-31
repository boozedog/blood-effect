import { Effect, pipe } from "effect"

export default pipe(
    Effect.succeed(3),
    Effect.map((x) => x * 4)
)
