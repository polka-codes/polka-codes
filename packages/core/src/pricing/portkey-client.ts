import { z } from 'zod'
import type { PortkeyPricingResponse } from './types.js'

const rate = z.object({ price: z.number().nonnegative() })
const pricingResponse = z.object({
  pay_as_you_go: z.object({
    request_token: rate,
    response_token: rate,
    cache_write_input_token: rate.optional(),
    cache_read_input_token: rate.optional(),
  }),
})

const PORTKEY_BASE_URL = 'https://api.portkey.ai/model-configs/pricing'
const TIMEOUT_MS = 5000
const MAX_RETRIES = 2

export async function fetchPricing(provider: string, model: string): Promise<PortkeyPricingResponse | null> {
  const url = `${PORTKEY_BASE_URL}/${provider}/${model}`

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 2 ** (attempt - 1) * 1000))
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) })
      if (response.ok) {
        const parsed = pricingResponse.safeParse(await response.json())
        return parsed.success ? parsed.data.pay_as_you_go : null
      }
      if (response.status < 500) return null
    } catch (error) {
      // Invalid JSON won't improve by repeating the request. Network failures can.
      if (error instanceof SyntaxError) return null
    }
  }
  return null
}
