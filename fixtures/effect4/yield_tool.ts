import { Effect, Console } from "effect"
import { search } from "tools"

export default Effect.gen(function* () {
    yield* Console.log("before", 1)
    const a = yield* search({ q: "alpha" })
    const b = yield* search({ q: "beta" })
    yield* Console.log("got", a, b)
    return { a, b }
})
