import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { convertPortkeyToModelInfo } from './converter.js'
import { fetchPricing } from './portkey-client.js'
import {
  completePrice,
  indexPrices,
  type ModelInfo,
  modelPriceSchema,
  normalizePricingProvider,
  type PriceLookup,
  pricingKey,
} from './types.js'

const cachedPrice = z.object({ pricing: modelPriceSchema, timestamp: z.number() })
const cacheFileSchema = z.object({ version: z.literal(2), prices: z.record(z.string(), cachedPrice) })
type CachedPricing = z.infer<typeof cachedPrice>

const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000 // 7 days

export class PricingService {
  #fallbackPrices: PriceLookup
  #cacheFile: string
  #cache?: Promise<Map<string, CachedPricing>>

  constructor(
    fallbackPrices: Record<string, Record<string, Partial<ModelInfo>>> = {},
    cacheFile = join(homedir(), '.config', 'polkacodes', 'pricing-cache.json'),
  ) {
    this.#fallbackPrices = indexPrices(fallbackPrices)
    this.#cacheFile = cacheFile
  }

  async #readCache(): Promise<Map<string, CachedPricing>> {
    try {
      const content = await readFile(this.#cacheFile, 'utf-8')
      const stored = cacheFileSchema.safeParse(JSON.parse(content))
      if (stored.success) return new Map(Object.entries(stored.data.prices))
    } catch {
      // The disk cache is optional.
    }
    return new Map()
  }

  async #save(cache: Map<string, CachedPricing>): Promise<void> {
    try {
      const dir = dirname(this.#cacheFile)
      await mkdir(dir, { recursive: true })

      const data = Object.fromEntries(cache)

      // Write to temp file first, then rename for atomic update
      const tempFile = `${this.#cacheFile}.${randomUUID()}.tmp`
      await writeFile(tempFile, JSON.stringify({ version: 2, prices: data }, null, 2), 'utf-8')
      await rename(tempFile, this.#cacheFile)
    } catch {
      // Ignore save errors
    }
  }

  async getPricing(provider: string, model: string): Promise<ModelInfo | undefined> {
    const key = pricingKey(provider, model)
    const overrides = this.#fallbackPrices(provider, model)
    const configured = completePrice(overrides)
    if (configured) return configured

    this.#cache ??= this.#readCache()
    const cache = await this.#cache
    const cached = cache.get(key)
    if (cached && Date.now() - cached.timestamp <= CACHE_TTL_MS) return completePrice({ ...cached.pricing, ...overrides })

    const rates = await fetchPricing(normalizePricingProvider(provider), model)
    if (!rates) return undefined
    const pricing = convertPortkeyToModelInfo(rates)
    cache.set(key, { pricing, timestamp: Date.now() })
    await this.#save(cache)
    return completePrice({ ...pricing, ...overrides })
  }
}
