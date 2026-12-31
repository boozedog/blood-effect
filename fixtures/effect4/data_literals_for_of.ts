import { Effect } from "effect"

export default Effect.gen(function* () {
    const obj = {
        id: 7,
        nested: { ok: true, tags: ["a", "b"] },
        "k-1": null,
    }
    const arr = [1, 2, 3, 4, 5]
    let sum = 0
    let skipped = 0
    for (const x of arr) {
        if (x === 3) {
            continue
        }
        if (x === 5) {
            break
        }
        sum = sum + x
    }
    for (const t of obj.nested.tags) {
        skipped = skipped + t.length
    }
    return {
        obj,
        sum,
        skipped,
        first: arr[0],
        missing: obj.nope === undefined,
    }
})
