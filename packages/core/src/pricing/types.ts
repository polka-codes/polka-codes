import { z } from 'zod'
import type { ModelInfo } from '../UsageMeter.js'

export type { ModelInfo }

export function normalizePricingProvider(provider: string): string {
  return provider === 'google-vertex' ? 'google' : provider
}

export function pricingKey(provider: string, model: string): string {
  return JSON.stringify([normalizePricingProvider(provider), model])
}

type Rates = Partial<ModelInfo>
export type PriceLookup = (provider: string, model: string) => Rates | undefined

export function indexPrices(prices: Record<string, Record<string, Rates>>): PriceLookup {
  const exact = new Map<string, Rates>()
  const aliases = new Map<string, string | undefined>()
  const aliasKey = (provider: string, model: string) => pricingKey(provider, model.replace(/[.-]/g, ''))
  for (const [provider, models] of Object.entries(prices)) {
    for (const [model, rates] of Object.entries(models)) {
      const key = pricingKey(provider, model)
      exact.set(key, rates)
      const alias = aliasKey(provider, model)
      // Legacy configurations omit punctuation. Only use an alias if it identifies one model.
      if (!aliases.has(alias)) aliases.set(alias, key)
      else if (aliases.get(alias) !== key) aliases.set(alias, undefined)
    }
  }
  return (provider, model) => {
    const match = exact.get(pricingKey(provider, model))
    if (match) return match
    const alias = aliases.get(aliasKey(provider, model))
    return alias === undefined ? undefined : exact.get(alias)
  }
}

const price = z.number().nonnegative()
export const modelPriceSchema = z.object({
  inputPrice: price,
  outputPrice: price,
  cacheReadsPrice: price.default(0),
  cacheWritesPrice: price.default(0),
})

export function completePrice(rates?: Partial<ModelInfo>): ModelInfo | undefined {
  if (!rates) return
  const result = modelPriceSchema.safeParse(rates)
  return result.success ? result.data : undefined
}

export interface PortkeyPricingResponse {
  request_token: {
    price: number // cents per token
  }
  response_token: {
    price: number // cents per token
  }
  cache_write_input_token?: {
    price: number // cents per token
  }
  cache_read_input_token?: {
    price: number // cents per token
  }
  additional_units?: Record<
    string,
    {
      price: number
    }
  >
}

export interface PortkeyPricingConfig {
  provider: string
  model: string
  pricing: PortkeyPricingResponse
}
