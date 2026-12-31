import { Effect, Schema } from "effect"
import { fetchAccount } from "tools"

export default Effect.gen(function* () {
    const Account = Schema.Struct({
        name: Schema.String,
        balance: Schema.Int,
        active: Schema.Boolean,
        tier: Schema.optional(Schema.String),
    })
    const raw1 = yield* fetchAccount({ id: "acct-1" })
    const raw2 = yield* fetchAccount({ id: "acct-2" })
    const raw3 = yield* fetchAccount({ id: "acct-3" })
    const a1 = Schema.decode(Account, raw1)
    const a2 = Schema.decode(Account, raw2)
    const a3 = Schema.decode(Account, raw3)
    const active = [a1, a2, a3].filter((account) => account.active)
    const labels = active.map((account) => `${account.name}:${account.balance}:${account.tier}`)
    let activeBalance = 0
    for (const account of active) {
        activeBalance = activeBalance + account.balance
    }
    return { labels, activeBalance }
})
