import { Effect } from "effect"
import { primaryLookup, cacheLookup } from "tools"

export default Effect.gen(function* () {
    const primary = yield* Effect.catchAll(
        primaryLookup({ key: "missing" }),
        (e) => Effect.succeed("primary failed: " + e)
    )
    const recovered = yield* Effect.orElse(
        primaryLookup({ key: "missing" }),
        () => cacheLookup({ key: "missing" })
    )
    const kept = yield* Effect.orElse(
        primaryLookup({ key: "present" }),
        () => cacheLookup({ key: "present" })
    )
    return { primary, recovered, kept }
})
