import { Effect, Clock } from "effect"
import { fetchNote } from "tools"

export default Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis
    const note = yield* fetchNote({ id: "n1" })
    const finished = yield* Clock.currentTimeMillis
    return { note, elapsed: finished - started }
})
