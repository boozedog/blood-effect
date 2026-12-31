import { Effect } from "effect"

export default Effect.gen(function* () {
    const a = [1]
    a.push(2)
    return a
})
