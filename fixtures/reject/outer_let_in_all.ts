import { Effect } from "effect"

export default Effect.gen(function* () {
    let n = 0
    const xs = yield* Effect.all([
        Effect.gen(function* () {
            n = n + 1
            return 1
        }),
    ])
    return { n, xs }
})
