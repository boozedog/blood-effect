import { Effect } from "effect"
import { fetchStatus } from "tools"

export default Effect.gen(function* () {
    const statuses = yield* Effect.all(
        [
            Effect.catchAll(
                fetchStatus({ service: "auth" }),
                (e) => Effect.succeed({ service: "auth", ok: false, error: e })
            ),
            Effect.catchAll(
                fetchStatus({ service: "billing" }),
                (e) => Effect.succeed({ service: "billing", ok: false, error: e })
            ),
            Effect.catchAll(
                fetchStatus({ service: "search" }),
                (e) => Effect.succeed({ service: "search", ok: false, error: e })
            ),
        ],
        { concurrency: 2 }
    )
    const down = statuses.filter((status) => !status.ok).map((status) => status.service)
    return {
        statuses,
        down,
        up: statuses.length - down.length,
    }
})
