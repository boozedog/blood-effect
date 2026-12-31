import { Effect } from "effect"

export default Effect.gen(function* () {
    try {
        return 1
    } catch (e) {
        return 2
    }
})
