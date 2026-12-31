import { Effect, Schema } from "effect"
import { fetchUser } from "tools"

export default Effect.gen(function* () {
    const User = Schema.Struct({
        name: Schema.String,
        age: Schema.Int,
    })
    const raw = yield* fetchUser({ id: "u1" })
    const user = Schema.decodeUnknownSync(User)(JSON.parse(raw))
    return user.name
})
