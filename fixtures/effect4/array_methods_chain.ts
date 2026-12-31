import { Effect } from "effect"

export default Effect.gen(function* () {
    const xs = [1, 2, 3, 4, 5, 6, 7, 8]
    const ys = xs.filter((x) => x % 2 === 0).map((x) => x * 10).slice(1, 3)
    const found = xs.find((x) => x > 4)
    const miss = xs.find((x) => x > 100)
    const tail = xs.slice(-2)
    return {
        ys,
        found,
        miss: miss === undefined,
        tail,
        len: xs.length,
    }
})
