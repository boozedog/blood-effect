import { Effect } from "effect"

export default Effect.gen(function* () {
    const who = "世界"
    const n = 1 + 2 * 3
    const line = `héllo ${who} — ${n} — ${true} — ${null} — ${undefined}`
    const s = "  café 🚀  "
    const pieces = s.trim().split(" ")
    return {
        line,
        pieces,
        len: "世界".length,
        has: s.includes("café"),
    }
})
