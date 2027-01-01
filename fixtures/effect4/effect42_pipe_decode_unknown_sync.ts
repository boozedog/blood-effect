import { Effect, Fiber, Schema, Schedule, pipe } from "effect"
import { search, flaky } from "tools"

export default Effect.gen(function* () {
    const User = Schema.Struct({
        name: Schema.String,
        age: Schema.Int,
    })
    const raw = "{\"name\":\"Ada\",\"age\":37}"
    const user = Schema.decodeUnknownSync(User)(JSON.parse(raw))
    const pipedDecoded = pipe(JSON.parse(raw), Schema.decodeUnknownSync(User))
    const single = yield* pipe(Effect.succeed(5))
    const piped = yield* pipe(
        Effect.succeed(3),
        Effect.map((x) => x * 4),
        Effect.flatMap((x) => Effect.succeed(x + 1))
    )
    const nested = yield* pipe(
        pipe(Effect.succeed(2), Effect.map((x) => x + 3)),
        Effect.map((x) => x * 2)
    )
    const child = yield* pipe(Effect.succeed(21), Effect.forkChild)
    const forked = yield* Fiber.join(child)
    const caught = yield* pipe(
        Effect.fail("boom"),
        Effect.catch((e) => Effect.succeed("caught:" + e)),
        Effect.map((x) => x + "!")
    )
    const caughtAll = yield* pipe(
        Effect.fail("boom-all"),
        Effect.catchAll((e) => Effect.succeed("all:" + e))
    )
    const fallback = yield* pipe(
        Effect.fail("nope"),
        Effect.orElse(() => Effect.succeed("fallback"))
    )
    const timedOut = yield* pipe(
        Effect.sleep(50),
        Effect.timeout(10),
        Effect.catch((e) => Effect.succeed("timed-out"))
    )
    const retried = yield* pipe(
        "retry",
        flaky,
        Effect.retry(Schedule.recurs(2)),
        Effect.map((x) => x + "!")
    )
    const searched = yield* pipe("alpha", search, Effect.map((s) => s + "!"))
    return [
        user.name,
        user.age,
        pipedDecoded.name,
        single,
        piped,
        nested,
        forked,
        caught,
        caughtAll,
        fallback,
        timedOut,
        retried,
        searched,
    ]
})
