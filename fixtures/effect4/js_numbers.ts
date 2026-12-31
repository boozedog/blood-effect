import { Effect } from "effect"

export default Effect.gen(function* () {
    const promoted = 9223372036854775807 + 1
    const promotedEq = promoted === 9223372036854775807 + 1
    const half = 1 / 2
    const exact = 6 / 2
    const mod = 5.5 % 2
    const nan = 0 / 0
    const inf = 1 / 0
    const negzero = -0
    const eq = 1 === 1.0
    const nanNe = nan !== nan
    const cmp = "a" < "b" && "b" <= "b" && "c" > "a"
    const truth = !!(0 || "" || null || undefined || false) === false && !!5
    return {
        promoted: `${promoted}`,
        promotedEq,
        half: `${half}`,
        exact: `${exact}`,
        mod: `${mod}`,
        nan: `${nan}`,
        inf: `${inf}`,
        negzero: `${negzero}`,
        eq,
        nanNe,
        cmp,
        truth,
    }
})
