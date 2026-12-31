import { Effect } from "effect"

export default Effect.gen(function* () {
    let n = 0
    while (n < 3) {
        n = n + 1
    }
    return n
})
