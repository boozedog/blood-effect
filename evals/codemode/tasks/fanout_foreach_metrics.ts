import { Effect, Console } from "effect"
import { fetchMetric } from "tools"

export default Effect.gen(function* () {
    const regions = ["us", "eu", "ap"]
    yield* Console.log("fetching", regions.length, "regions")
    const metrics = yield* Effect.forEach(
        regions,
        (region) => fetchMetric({ region }),
        { concurrency: 3 }
    )
    const healthy = metrics.filter((metric) => metric.errorRate < 0.05)
    const names = healthy.map((metric) => metric.region)
    yield* Console.log("healthy", names.length)
    return { names, sampled: metrics.length }
})
