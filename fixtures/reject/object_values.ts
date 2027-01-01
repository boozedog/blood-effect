import { Effect } from "effect"

export default Effect.gen(function* () {
    const o = { a: 1 }
    return Object.values(o)
})
