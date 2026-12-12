import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PricingService } from './pricing-service'

describe('PricingService', () => {
  let dir: string
  let cacheFile: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'polka-pricing-'))
    cacheFile = join(dir, 'pricing-cache.json')
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  test('returns fallback pricing when available', async () => {
    const fallbackPrices = {
      anthropic: {
        claude3opus: {
          inputPrice: 15,
          outputPrice: 75,
          cacheWritesPrice: 18.75,
          cacheReadsPrice: 1.5,
        },
      },
    }

    const service = new PricingService(fallbackPrices, cacheFile)
    const result = await service.getPricing('anthropic', 'claude-3-opus')

    expect(result).toEqual({
      inputPrice: 15,
      outputPrice: 75,
      cacheWritesPrice: 18.75,
      cacheReadsPrice: 1.5,
    })
  })

  test('normalizes provider names', async () => {
    const fallbackPrices = {
      google: {
        gemini15pro: {
          inputPrice: 1.25,
          outputPrice: 5,
          cacheWritesPrice: 0,
          cacheReadsPrice: 0.31,
        },
      },
    }

    const service = new PricingService(fallbackPrices, cacheFile)
    const result = await service.getPricing('google-vertex', 'gemini-1.5-pro')

    expect(result).toEqual({
      inputPrice: 1.25,
      outputPrice: 5,
      cacheWritesPrice: 0,
      cacheReadsPrice: 0.31,
    })
  })

  test('normalizes model names', async () => {
    const fallbackPrices = {
      anthropic: {
        claude3opus: {
          inputPrice: 15,
          outputPrice: 75,
          cacheWritesPrice: 18.75,
          cacheReadsPrice: 1.5,
        },
      },
    }

    const service = new PricingService(fallbackPrices, cacheFile)
    const result = await service.getPricing('anthropic', 'claude-3-opus')

    expect(result).toEqual({
      inputPrice: 15,
      outputPrice: 75,
      cacheWritesPrice: 18.75,
      cacheReadsPrice: 1.5,
    })
  })

  test('returns undefined when the registry reports an unknown model', async () => {
    const fetch = spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 404 }))
    try {
      const service = new PricingService({}, cacheFile)
      expect(await service.getPricing('unknown', 'unknown-model')).toBeUndefined()
      expect(fetch).toHaveBeenCalledTimes(1)
    } finally {
      fetch.mockRestore()
    }
  })

  test('handles partial pricing data', async () => {
    const fallbackPrices = {
      anthropic: {
        claude3opus: {
          inputPrice: 15,
          outputPrice: 75,
          // Missing cache prices
        },
      },
    }

    const service = new PricingService(fallbackPrices, cacheFile)
    const result = await service.getPricing('anthropic', 'claude-3-opus')

    expect(result).toEqual({
      inputPrice: 15,
      outputPrice: 75,
      cacheWritesPrice: 0,
      cacheReadsPrice: 0,
    })
  })

  test('discards legacy cached prices and incomplete registry responses', async () => {
    await writeFile(cacheFile, JSON.stringify({ 'fixture:model': { pricing: { inputPrice: 0, outputPrice: 0 }, timestamp: Date.now() } }))
    const fetch = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ pay_as_you_go: { request_token: { price: 0 } } }))
    try {
      const service = new PricingService({ fixture: { model: { inputPrice: 0 } } }, cacheFile)
      expect(await service.getPricing('fixture', 'model')).toBeUndefined()
      expect(fetch).toHaveBeenCalledTimes(1)
    } finally {
      fetch.mockRestore()
    }
  })

  test('uses cached registry prices across service instances', async () => {
    const fetch = spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ pay_as_you_go: { request_token: { price: 0.00025 }, response_token: { price: 0.001 } } }),
    )
    try {
      const first = new PricingService({}, cacheFile)
      const price = await first.getPricing('anthropic', 'claude-new')
      expect(price?.inputPrice).toBe(2.5)

      const second = new PricingService({}, cacheFile)
      expect(await second.getPricing('anthropic', 'claude-new')).toEqual(price)
      const override = new PricingService({ anthropic: { 'claude-new': { inputPrice: 0 } } }, cacheFile)
      expect(await override.getPricing('anthropic', 'claude-new')).toMatchObject({ inputPrice: 0, outputPrice: 10 })
      expect(fetch).toHaveBeenCalledTimes(1)
    } finally {
      fetch.mockRestore()
    }
  })
})
