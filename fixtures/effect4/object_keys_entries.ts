import { Effect, Schema } from "effect"
import { fetchCounts } from "tools"

export default Effect.gen(function* () {
    const literal = { beta: 2, alpha: 1, "k-1": 0 }
    const literalKeys = Object.keys(literal)
    const literalEntries = Object.entries(literal)
    const counts = yield* fetchCounts("monday")
    const countKeys = Object.keys(counts)
    const countEntries = Object.entries(counts)
    let total = 0
    for (const entry of countEntries) {
        total = total + entry[1]
    }
    const S = Schema.Struct({ a: Schema.String, b: Schema.String, c: Schema.String })
    const decoded = Schema.decode(S, "{\"c\":\"3\",\"a\":\"1\",\"b\":\"2\"}")
    const decodedKeys = Object.keys(decoded)
    const decodedEntries = Object.entries(decoded)
    return {
        literalKeys,
        literalEntries,
        countKeys,
        countEntries,
        total,
        decodedKeys,
        decodedEntries,
    }
})
