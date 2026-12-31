import { Effect } from "effect"

export default Effect.gen(function* () {
    const base = 5
    let total = 0
    if (false) {
        total = 100
    } else if (true) {
        const base = 2
        total = total + base
    } else {
        total = 200
    }
    total = total + base
    let i = 0
    for (const x of [1, 2, 3, 4]) {
        if (x === 3) {
            continue
        }
        if (x === 4) {
            break
        }
        i = i + x
    }
    return { total, i }
})
