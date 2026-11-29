import type { Config } from '@polka-codes/cli-shared'
import type { ConfigRule, ProviderConfig } from '@polka-codes/core'
import { AiProvider } from './getModel'

export const DEFAULT_MODELS = {
  [AiProvider.Anthropic]: 'claude-sonnet-4-20250514',
  [AiProvider.DeepSeek]: 'deepseek-v4-flash',
  [AiProvider.OpenRouter]: 'google/gemini-2.5-pro',
  [AiProvider.OpenAI]: 'gpt-5-2025-08-07',
  [AiProvider.OpenAICompatible]: 'gpt-4o',
  [AiProvider.GoogleVertex]: 'gemini-2.5-pro',
  [AiProvider.Google]: 'gemini-2.5-pro',
} as const satisfies Record<AiProvider, string>

export type ModelOverride = {
  provider?: string
  model?: string
  parameters?: Record<string, unknown>
}

export class ApiProviderConfig {
  readonly defaultProvider?: AiProvider
  readonly providers: Readonly<Partial<Record<AiProvider, ProviderConfig>>>
  readonly commands?: Config['commands']
  readonly defaultParameters: Record<string, unknown>

  constructor(config: Config) {
    this.defaultProvider = config.defaultProvider as AiProvider | undefined
    this.defaultParameters = config.defaultParameters ?? {}
    this.providers = config.providers ?? {}
    this.commands = config.commands
  }

  getConfigForCommand(command: string, override?: ModelOverride) {
    const commandConfig = this.commands?.[command]
    const defaultConfig = this.commands?.default
    const mergedConfig = { ...defaultConfig, ...commandConfig }
    if (!override) return this.resolveModelConfig(mergedConfig)

    const provider = override.provider ?? mergedConfig.provider ?? this.defaultProvider
    const sameProvider = provider === (mergedConfig.provider ?? this.defaultProvider)
    return this.resolveModelConfig({
      ...mergedConfig,
      provider,
      model: override.model ?? (sameProvider ? mergedConfig.model : undefined),
      parameters: { ...(sameProvider ? mergedConfig.parameters : undefined), ...override.parameters },
    })
  }

  resolveModelConfig(config: {
    provider?: string
    model?: string
    parameters?: Record<string, unknown>
    budget?: number
    rules?: ConfigRule[] | string
  }) {
    const { provider, model, parameters, budget, rules } = config
    const finalProvider = (provider as AiProvider) ?? this.defaultProvider
    if (!finalProvider) {
      return undefined
    }
    const { apiKey, defaultModel, defaultParameters, location, project, keyFile, baseUrl, name } = this.providers[finalProvider] ?? {}
    const finalModel = model ?? defaultModel ?? DEFAULT_MODELS[finalProvider]
    const finalParameters = {
      ...this.defaultParameters,
      ...(defaultParameters ?? {}),
      ...(parameters ?? {}),
    }
    return {
      provider: finalProvider,
      model: finalModel,
      apiKey,
      location,
      project,
      keyFile,
      baseUrl,
      name,
      parameters: finalParameters,
      budget,
      rules,
    }
  }
}
