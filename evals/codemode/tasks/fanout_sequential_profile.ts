import { Effect } from "effect"
import { fetchProfile, fetchOrders } from "tools"

export default Effect.gen(function* () {
    const profile = yield* fetchProfile({ userId: "u-1" })
    const orders = yield* fetchOrders({ userId: "u-1" })
    let total = 0
    for (const order of orders) {
        total = total + order.amount
    }
    const shipped = orders.filter((order) => order.status === "shipped")
    return {
        name: profile.name,
        orderCount: orders.length,
        shippedCount: shipped.length,
        total,
    }
})
