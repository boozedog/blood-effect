import { Effect } from "effect"

export default Effect.gen(function* () {
    const s = "  café 🚀  "
    const trimmed = s.trim()
    const parts = trimmed.split(" ")
    const has = s.includes("é 🚀")
    const missing = s.includes("zz")
    return {
        trimmed,
        parts,
        has,
        missing,
        asciiLen: "hello".length,
        unicodeLen: "🚀é".length,
    }
})
