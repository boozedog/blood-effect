import { Effect } from "effect"

export default Effect.map(Effect.succeed(1), (x) => {
    if (x === 1) {
        return 10
    }
})
