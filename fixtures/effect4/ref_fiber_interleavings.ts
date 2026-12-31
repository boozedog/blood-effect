import { Effect, Fiber, Ref } from "effect"

export default Effect.gen(function* () {
    const r = yield* Ref.make(0)
    const f = yield* Fiber.fork(Effect.gen(function* () {
        yield* Ref.update(r, (x) => x + 1)
        yield* Effect.sleep(10)
        yield* Ref.update(r, (x) => x + 10)
        return "f"
    }))
    const g = yield* Fiber.fork(Effect.gen(function* () {
        yield* Ref.update(r, (x) => x + 100)
        return "g"
    }))
    const bad = yield* Fiber.fork(Effect.fail("boom"))
    const gv = yield* Fiber.join(g)
    const fv = yield* Fiber.join(f)
    const caught = yield* Effect.catchAll(
        Fiber.join(bad),
        (e) => Effect.succeed("caught:" + e)
    )
    const final = yield* Ref.get(r)
    return [gv, fv, caught, final]
})
