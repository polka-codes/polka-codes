import { describe, expect, test } from 'bun:test'
import { convertPortkeyToModelInfo } from './converter'
import type { PortkeyPricingResponse } from './types'

describe('convertPortkeyToModelInfo', () => {
  test('converts full pricing data correctly', () => {
    const portkey: PortkeyPricingResponse = {
      request_token: { price: 0.00025 },
      response_token: { price: 0.0015 },
      cache_write_input_token: { price: 0.000375 },
      cache_read_input_token: { price: 0.00003 },
    }

    const result = convertPortkeyToModelInfo(portkey)

    expect(result).toEqual({
      inputPrice: 2.5,
      outputPrice: 15,
      cacheWritesPrice: 3.75,
      cacheReadsPrice: 0.3,
    })
  })

  test('handles missing fields with zero defaults', () => {
    const portkey: PortkeyPricingResponse = {
      request_token: { price: 0.00025 },
      response_token: { price: 0.0015 },
    }

    const result = convertPortkeyToModelInfo(portkey)

    expect(result).toEqual({
      inputPrice: 2.5,
      outputPrice: 15,
      cacheWritesPrice: 0,
      cacheReadsPrice: 0,
    })
  })

  test('conversion formula is correct', () => {
    const portkey: PortkeyPricingResponse = {
      request_token: { price: 0.0001 },
      response_token: { price: 0.0004 },
    }

    const result = convertPortkeyToModelInfo(portkey)

    expect(result.inputPrice).toBe(1)
    expect(result.outputPrice).toBe(4)
  })
})
