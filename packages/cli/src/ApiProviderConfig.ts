import type { Config } from '@polka-codes/cli-shared'
import type { BaseModelConfig, ConfigRule, ProviderConfig } from '@polka-codes/core'
import type { ModelTier } from '@polka-codes/workflow'
import { ConfigurationError } from './errors'
import { AiProvider } from './getModel'

export const DEFAULT_MODELS = {
  [AiProvider.Anthropic]: 'claude-sonnet-4-20250514',
  [AiProvider.DeepSeek]: 'deepseek-flash',
  [AiProvider.OpenRouter]: 'google/gemini-2.5-pro',
  [AiProvider.OpenAI]: 'gpt-5-2025-08-07',
  [AiProvider.OpenAICompatible]: 'gpt-4o',
  [AiProvider.GoogleVertex]: 'gemini-2.5-pro',
  [AiProvider.Google]: 'gemini-2.5-pro',
} as const satisfies Record<AiProvider, string>

export type ModelOverride = BaseModelConfig
export type ResolvedModel = NonNullable<ReturnType<ApiProviderConfig['resolveModelConfig']>>

export class ApiProviderConfig {
  readonly defaultProvider?: AiProvider
  readonly providers: Readonly<Partial<Record<AiProvider, ProviderConfig>>>
  readonly #modelTiers?: Config['modelTiers']
  readonly commands?: Config['commands']
  readonly defaultParameters: Record<string, unknown>

  constructor(config: Config) {
    this.defaultProvider = config.defaultProvider as AiProvider | undefined
    this.defaultParameters = config.defaultParameters ?? {}
    this.providers = config.providers ?? {}
    this.#modelTiers = config.modelTiers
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

  selectModels(tier: ModelTier, limit: number) {
    const models: ResolvedModel[] = []
    for (const entry of this.#modelTiers?.[tier] ?? []) {
      const target = this.resolveModelConfig(entry)
      if (!target || !Object.hasOwn(DEFAULT_MODELS, target.provider))
        throw new ConfigurationError(`Set a supported provider for ${entry.model} in modelTiers.${tier}.`)
      if (models.some(({ provider, model }) => provider === target.provider && model === target.model)) continue
      models.push(target)
      if (models.length === limit) break
    }
    if (!models.length) throw new ConfigurationError(`Configure at least one model in modelTiers.${tier} in .polkacodes.yml.`)
    return models
  }

  resolveModelConfig(config: ModelOverride & { budget?: number; rules?: ConfigRule[] | string }) {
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
