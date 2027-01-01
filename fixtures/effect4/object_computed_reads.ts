import { Effect } from "effect"

export default Effect.gen(function* () {
    const obj = { alpha: 1, beta: "two", "k-1": null }
    const key = "alpha"
    const strKey = "beta"
    const missingKey = "missing"
    const nested = { inner: { value: 7 } }
    const innerKey = "inner"
    const valueKey = "value"
    return {
        literal: obj["beta"],
        dynamic: obj[key],
        dynamicStr: obj[strKey],
        nullField: obj["k-1"] === null,
        missingIsUndefined: obj[missingKey] === undefined,
        missingIsNull: obj[missingKey] === null,
        nestedRead: nested[innerKey][valueKey],
    }
})
