import { Effect } from "effect"
import { fetchProduct } from "tools"

export default Effect.gen(function* () {
    const products = yield* Effect.all(
        [
            fetchProduct({ sku: "sku-a" }),
            fetchProduct({ sku: "sku-b" }),
            fetchProduct({ sku: "sku-c" }),
            fetchProduct({ sku: "sku-d" }),
        ],
        { concurrency: 2 }
    )
    const inStock = products.filter((product) => product.stock > 0)
    const labels = inStock.map((product) => product.sku + ":" + product.stock)
    let totalStock = 0
    for (const product of inStock) {
        totalStock = totalStock + product.stock
    }
    return {
        labels,
        inStock: inStock.length,
        totalStock,
    }
})
