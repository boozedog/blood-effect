import { Effect } from "effect"

export default Effect.gen(function* () {
    const xs = [1, 2].map((x) => {
        yield* Effect.succeed(x)
        return x
    })
    return xs
})
