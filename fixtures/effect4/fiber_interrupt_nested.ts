import { Effect, Fiber, Ref } from "effect"
import { slow } from "tools"

export default Effect.gen(function* () {
    const r = yield* Ref.make(0)
    const parent = yield* Fiber.fork(Effect.gen(function* () {
        const c1 = yield* Fiber.fork(Effect.gen(function* () {
            yield* slow("c1")
            yield* Ref.update(r, (x) => x + 1)
            return 1
        }))
        const c2 = yield* Fiber.fork(Effect.gen(function* () {
            yield* slow("c2")
            yield* Ref.update(r, (x) => x + 10)
            return 2
        }))
        yield* Effect.sleep(100)
        return 0
    }))
    const bg = yield* Fiber.fork(Effect.gen(function* () {
        yield* Effect.sleep(100)
        yield* Ref.update(r, (x) => x + 100)
        return "bg"
    }))
    const b = yield* Fiber.fork(Effect.succeed(1))
    const bv = yield* Fiber.join(b)
    yield* Fiber.interrupt(parent)
    const afterInterrupt = yield* Ref.get(r)
    const bgv = yield* Fiber.join(bg)
    yield* Ref.update(r, (x) => x + 5)
    const final = yield* Ref.get(r)
    return [bv, afterInterrupt, bgv, final]
})
