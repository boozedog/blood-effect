import { Effect } from "effect"

export default Effect.gen(function* () {
    const arr = [7, 8]
    const s = "ab"
    return {
        numKeys: Object.keys(42),
        boolKeys: Object.keys(true),
        strKeys: Object.keys(s),
        strEntries: Object.entries(s),
        arrKeys: Object.keys(arr),
        arrEntries: Object.entries(arr),
    }
})
