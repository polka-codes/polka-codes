import { AiProvider } from './getModel'

export type ModelInfo = {
  inputPrice: number // USD per 1 M prompt tokens
  outputPrice: number // USD per 1 M completion tokens
  cacheWritesPrice: number // prompt-caching write cost (where offered)
  cacheReadsPrice: number // prompt-caching read/"cached input" cost
  supportsThinking?: boolean
}

const geminiCarbonPrice = { inputPrice: 4, outputPrice: 20, cacheWritesPrice: 0, cacheReadsPrice: 0.2, supportsThinking: true }
const googleModelPrices = {
  'gemini-4-carbon': geminiCarbonPrice,
  'gemini-4-neon': { inputPrice: 3, outputPrice: 15, cacheWritesPrice: 0, cacheReadsPrice: 0.15, supportsThinking: true },
  'gemini-4-hydrogen': { inputPrice: 1.5, outputPrice: 7.5, cacheWritesPrice: 0, cacheReadsPrice: 0.075, supportsThinking: true },
  'gemini-4-argon': geminiCarbonPrice,
  // Standard rates before the temporary year-end Flash discounts.
  'gemini-3.8-flash': { inputPrice: 1.5, outputPrice: 7.5, cacheWritesPrice: 0, cacheReadsPrice: 0.15, supportsThinking: true },
  'gemini-3.6-flash': { inputPrice: 1.5, outputPrice: 7.5, cacheWritesPrice: 0, cacheReadsPrice: 0.15, supportsThinking: true },
  'gemini-3.5-flash': { inputPrice: 1.5, outputPrice: 9, cacheWritesPrice: 0, cacheReadsPrice: 0.15, supportsThinking: true },
  'gemini-3.5-flash-lite': { inputPrice: 0.3, outputPrice: 2.5, cacheWritesPrice: 0, cacheReadsPrice: 0.03, supportsThinking: true },
  'gemini-3.1-pro-preview': { inputPrice: 2, outputPrice: 12, cacheWritesPrice: 0, cacheReadsPrice: 0.2, supportsThinking: true },
  'gemini-3.1-flash-lite': { inputPrice: 0.25, outputPrice: 1.5, cacheWritesPrice: 0, cacheReadsPrice: 0.025, supportsThinking: true },
  'gemini-3-flash-preview': { inputPrice: 0.5, outputPrice: 3, cacheWritesPrice: 0, cacheReadsPrice: 0.05, supportsThinking: true },
  'gemini-1.5-pro': { inputPrice: 1.25, outputPrice: 5, cacheWritesPrice: 0, cacheReadsPrice: 0.31, supportsThinking: false },
  'gemini-1.5-flash': { inputPrice: 0.075, outputPrice: 0.3, cacheWritesPrice: 0, cacheReadsPrice: 0.01875, supportsThinking: false },
  'gemini-2.0-flash': { inputPrice: 0.1, outputPrice: 0.4, cacheWritesPrice: 0, cacheReadsPrice: 0.025, supportsThinking: false },
  'gemini-2.5-pro': { inputPrice: 1.25, outputPrice: 10, cacheWritesPrice: 1.625, cacheReadsPrice: 0.125, supportsThinking: true },
  'gemini-2.5-flash': { inputPrice: 0.3, outputPrice: 2.5, cacheWritesPrice: 0, cacheReadsPrice: 0.075, supportsThinking: true },
  'gemini-2.5-flash-lite': { inputPrice: 0.1, outputPrice: 0.4, cacheWritesPrice: 0, cacheReadsPrice: 0.025, supportsThinking: false },
  'gemini-3-pro-preview': {
    inputPrice: 2,
    outputPrice: 12,
    cacheWritesPrice: 2.375,
    cacheReadsPrice: 0.2,
    supportsThinking: true,
  },
  'gemini-3-pro': {
    inputPrice: 2,
    outputPrice: 12,
    cacheWritesPrice: 2.375,
    cacheReadsPrice: 0.2,
    supportsThinking: true,
  },
} satisfies Record<string, ModelInfo>

const deepSeekFlashPrice = { inputPrice: 0.3, outputPrice: 1.2, cacheWritesPrice: 0, cacheReadsPrice: 0.006, supportsThinking: true }
const gpt56SolPrice = { inputPrice: 5, outputPrice: 30, cacheWritesPrice: 6.25, cacheReadsPrice: 0.5, supportsThinking: true }

const prices = {
  [AiProvider.Anthropic]: {
    'claude-fable-5-2': { inputPrice: 8, outputPrice: 40, cacheWritesPrice: 10, cacheReadsPrice: 0.2, supportsThinking: false },
    'claude-opus-5-5': { inputPrice: 4, outputPrice: 20, cacheWritesPrice: 5, cacheReadsPrice: 0.2, supportsThinking: false },
    'claude-sonnet-5-5': { inputPrice: 2, outputPrice: 10, cacheWritesPrice: 2.5, cacheReadsPrice: 0.1, supportsThinking: false },
    'claude-haiku-5-5': { inputPrice: 0.1, outputPrice: 0.5, cacheWritesPrice: 0.125, cacheReadsPrice: 0.01, supportsThinking: false },
    'claude-fable-5-1': { inputPrice: 10, outputPrice: 50, cacheWritesPrice: 12.5, cacheReadsPrice: 0.25, supportsThinking: false },
    'claude-fable-5': { inputPrice: 10, outputPrice: 50, cacheWritesPrice: 12.5, cacheReadsPrice: 1, supportsThinking: false },
    'claude-opus-5': { inputPrice: 5, outputPrice: 25, cacheWritesPrice: 6.25, cacheReadsPrice: 0.5, supportsThinking: false },
    'claude-opus-4-8': { inputPrice: 5, outputPrice: 25, cacheWritesPrice: 6.25, cacheReadsPrice: 0.5, supportsThinking: false },
    'claude-sonnet-5': { inputPrice: 2, outputPrice: 10, cacheWritesPrice: 2.5, cacheReadsPrice: 0.2, supportsThinking: false },
    'claude-haiku-4-5': { inputPrice: 1, outputPrice: 5, cacheWritesPrice: 1.25, cacheReadsPrice: 0.1, supportsThinking: true },
    'claude-haiku-4-5-20251001': { inputPrice: 1, outputPrice: 5, cacheWritesPrice: 1.25, cacheReadsPrice: 0.1, supportsThinking: true },
    'claude-opus-4-5-20251101': { inputPrice: 5, outputPrice: 25, cacheWritesPrice: 6.25, cacheReadsPrice: 0.5, supportsThinking: true },
    'claude-sonnet-4-5-20250929': { inputPrice: 3, outputPrice: 15, cacheWritesPrice: 3.75, cacheReadsPrice: 0.3, supportsThinking: true },
    'claude-opus-4-20250514': { inputPrice: 15, outputPrice: 75, cacheWritesPrice: 18.75, cacheReadsPrice: 1.5, supportsThinking: true },
    'claude-opus-4-1-20250805': { inputPrice: 15, outputPrice: 75, cacheWritesPrice: 18.75, cacheReadsPrice: 1.5, supportsThinking: true },
    'claude-sonnet-4-20250514': { inputPrice: 3, outputPrice: 15, cacheWritesPrice: 3.75, cacheReadsPrice: 0.3, supportsThinking: true },
    'claude-3-7-sonnet-20250219': { inputPrice: 3, outputPrice: 15, cacheWritesPrice: 3.75, cacheReadsPrice: 0.3, supportsThinking: true },
    'claude-3-5-sonnet-20241022': { inputPrice: 3, outputPrice: 15, cacheWritesPrice: 3.75, cacheReadsPrice: 0.3, supportsThinking: false },
    'claude-3-5-haiku-20241022': { inputPrice: 0.8, outputPrice: 4.0, cacheWritesPrice: 1, cacheReadsPrice: 0.08, supportsThinking: false },
  },

  [AiProvider.DeepSeek]: {
    // Use the peak rates for budget estimates.
    'deepseek-flash': deepSeekFlashPrice,
    'deepseek-v4-flash': deepSeekFlashPrice,
    'deepseek-v4-flash-vision-exp': deepSeekFlashPrice,
    'deepseek-v4-pro': { inputPrice: 1.32, outputPrice: 3.96, cacheWritesPrice: 0, cacheReadsPrice: 0.044, supportsThinking: true },
  },

  [AiProvider.OpenRouter]: {
    // openrouter provides usage info in the response
  },

  [AiProvider.OpenAI]: {
    // Standard short-context rates with 30-minute cache writes where offered.
    'gpt-6.3-astra': { inputPrice: 8, outputPrice: 40, cacheWritesPrice: 10, cacheReadsPrice: 0.4, supportsThinking: true },
    'gpt-6.2-astra': { inputPrice: 8, outputPrice: 40, cacheWritesPrice: 10, cacheReadsPrice: 0.4, supportsThinking: true },
    'gpt-6.2-sol': { inputPrice: 2, outputPrice: 10, cacheWritesPrice: 2.5, cacheReadsPrice: 0.1, supportsThinking: true },
    'gpt-6.1-sol': { inputPrice: 2, outputPrice: 10, cacheWritesPrice: 2.5, cacheReadsPrice: 0.1, supportsThinking: true },
    'gpt-6.1-terra': { inputPrice: 1, outputPrice: 5, cacheWritesPrice: 1.25, cacheReadsPrice: 0.05, supportsThinking: true },
    'gpt-6-astra': { inputPrice: 10, outputPrice: 50, cacheWritesPrice: 12.5, cacheReadsPrice: 1, supportsThinking: true },
    'gpt-6-sol': { inputPrice: 2, outputPrice: 10, cacheWritesPrice: 2.5, cacheReadsPrice: 0.2, supportsThinking: true },
    'gpt-6-luna': { inputPrice: 0.1, outputPrice: 0.5, cacheWritesPrice: 0.125, cacheReadsPrice: 0.01, supportsThinking: true },
    'gpt-5.6': gpt56SolPrice,
    'gpt-5.6-sol': gpt56SolPrice,
    'gpt-5.6-terra': { inputPrice: 2, outputPrice: 12, cacheWritesPrice: 2.5, cacheReadsPrice: 0.2, supportsThinking: true },
    'gpt-5.6-luna': { inputPrice: 0.2, outputPrice: 1.2, cacheWritesPrice: 0.25, cacheReadsPrice: 0.02, supportsThinking: true },
    'gpt-5.5': { inputPrice: 5, outputPrice: 30, cacheWritesPrice: 0, cacheReadsPrice: 0.5, supportsThinking: true },
    'gpt-5.4': { inputPrice: 2.5, outputPrice: 15, cacheWritesPrice: 0, cacheReadsPrice: 0.25, supportsThinking: true },
    'gpt-5.4-mini': { inputPrice: 0.75, outputPrice: 4.5, cacheWritesPrice: 0, cacheReadsPrice: 0.075, supportsThinking: true },
    'gpt-4o': { inputPrice: 2.5, outputPrice: 10, cacheWritesPrice: 0, cacheReadsPrice: 1.25, supportsThinking: false },
    'gpt-4o-mini': { inputPrice: 0.15, outputPrice: 0.6, cacheWritesPrice: 0, cacheReadsPrice: 0.075, supportsThinking: false },
    o1: { inputPrice: 15, outputPrice: 60, cacheWritesPrice: 0, cacheReadsPrice: 7.5, supportsThinking: true },
    'o3-mini': { inputPrice: 1.1, outputPrice: 4.4, cacheWritesPrice: 0, cacheReadsPrice: 0.55, supportsThinking: true },
    'gpt-5-2025-08-07': { inputPrice: 1.25, outputPrice: 10, cacheWritesPrice: 0, cacheReadsPrice: 0.125, supportsThinking: true },
    'gpt-5-mini-2025-08-07': { inputPrice: 0.25, outputPrice: 2, cacheWritesPrice: 0, cacheReadsPrice: 0.025, supportsThinking: false },
    'gpt-5-nano-2025-08-07': { inputPrice: 0.05, outputPrice: 0.4, cacheWritesPrice: 0, cacheReadsPrice: 0.005, supportsThinking: false },
    'gpt-5.1-2025-11-13': { inputPrice: 1.25, outputPrice: 10, cacheWritesPrice: 0, cacheReadsPrice: 0.125, supportsThinking: true },
    'gpt-5.1-codex': { inputPrice: 1.25, outputPrice: 10, cacheWritesPrice: 0, cacheReadsPrice: 0.125, supportsThinking: true },
  },

  [AiProvider.OpenAICompatible]: {
    // OpenAI-compatible providers have varying pricing
    // Configure pricing in your config file for accurate cost tracking
  },

  [AiProvider.GoogleVertex]: googleModelPrices,
  [AiProvider.Google]: googleModelPrices,
} as const satisfies Record<AiProvider, Record<string, ModelInfo>>

export default prices

export function inferModelPrice(modelId: string, provider?: string): ModelInfo | undefined {
  const catalogs: Record<string, Record<string, ModelInfo>> = prices
  const separator = modelId.indexOf('/')
  if (separator !== -1) {
    const publisher = modelId.slice(0, separator)
    const model = modelId.slice(separator + 1)
    const catalog = Object.hasOwn(catalogs, publisher) ? catalogs[publisher] : undefined
    return catalog && Object.hasOwn(catalog, model) ? catalog[model] : undefined
  }

  const providerCatalog = provider && Object.hasOwn(catalogs, provider) ? catalogs[provider] : undefined
  if (providerCatalog && Object.hasOwn(providerCatalog, modelId)) return providerCatalog[modelId]

  let inferred: ModelInfo | undefined
  for (const catalog of Object.values(catalogs)) {
    if (!Object.hasOwn(catalog, modelId)) continue
    const rates = catalog[modelId]
    if (inferred && inferred !== rates) return undefined
    inferred = rates
  }
  return inferred
}
