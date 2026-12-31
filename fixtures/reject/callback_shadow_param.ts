import { Effect } from "effect"

export default Effect.map(Effect.succeed(1), (x) => {
    const x = 2
    return x
})
