import { Effect, Fiber, Ref } from "effect"
import { fetchPrice, fetchDiscount } from "tools"

export default Effect.gen(function* () {
    const seen = yield* Ref.make(0)
    const subtotalFiber = yield* Fiber.fork(
        Effect.gen(function* () {
            const price = yield* fetchPrice({ sku: "sku-1" })
            yield* Ref.update(seen, (n) => n + 1)
            return price.price * price.quantity
        })
    )
    const discountFiber = yield* Fiber.fork(
        Effect.gen(function* () {
            const discount = yield* fetchDiscount({ sku: "sku-1" })
            yield* Ref.update(seen, (n) => n + 1)
            return discount.percent
        })
    )
    const subtotal = yield* Fiber.join(subtotalFiber)
    const discount = yield* Fiber.join(discountFiber)
    const workers = yield* Ref.get(seen)
    return {
        subtotal,
        discount,
        total: subtotal - (subtotal * discount / 100),
        workers,
    }
})
