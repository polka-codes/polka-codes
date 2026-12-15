import { appendFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { inspect } from 'node:util'
import { createAnthropic } from '@ai-sdk/anthropic'
import { createDeepSeek } from '@ai-sdk/deepseek'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { createVertex } from '@ai-sdk/google-vertex'
import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { LanguageModelV4 } from '@ai-sdk/provider'
import { createOpenRouter } from '@openrouter/ai-sdk-provider'
import { getEnv } from './env'
import { ConfigurationError } from './errors'

const INTERLEAVED_THINKING_BETA = 'interleaved-thinking-2025-05-14'

function headersToObject(headers: HeadersInit | undefined): Record<string, string> | undefined {
  if (!headers) {
    return undefined
  }
  if (headers instanceof Headers) {
    return Object.fromEntries(headers.entries())
  }
  if (Array.isArray(headers)) {
    return Object.fromEntries(headers)
  }
  return headers
}

function redactHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!headers) {
    return undefined
  }
  const redactedHeaders: Record<string, string> = {}
  const sensitiveKeywords = ['authorization', 'cookie', 'key', 'token']
  for (const [key, value] of Object.entries(headers)) {
    if (sensitiveKeywords.some((keyword) => key.toLowerCase().includes(keyword))) {
      redactedHeaders[key] = 'REDACTED'
    } else {
      redactedHeaders[key] = value
    }
  }
  return redactedHeaders
}
export enum AiProvider {
  Anthropic = 'anthropic',
  DeepSeek = 'deepseek',
  OpenRouter = 'openrouter',
  OpenAI = 'openai',
  OpenAICompatible = 'openai-compatible',
  GoogleVertex = 'google-vertex',
  Google = 'google',
}

export const DEFAULT_OPENAI_COMPATIBLE_NAME = 'OpenAI Compatible'

export type ModelConfig = {
  provider: AiProvider
  model: string
  apiKey?: string
  baseUrl?: string
  location?: string
  project?: string
  keyFile?: string
  name?: string // For OpenAI-compatible providers
}

export const getModel = (config: ModelConfig, debugLogging = false, cwd = process.cwd()): LanguageModelV4 => {
  const configuredTraceFile = getEnv().TRACING_FILE
  const traceFile = configuredTraceFile ? resolve(cwd, configuredTraceFile) : undefined

  const fetchOverride: typeof fetch | undefined =
    debugLogging || traceFile
      ? ((async (url, options) => {
          const requestBody = options?.body ? JSON.parse(options.body as string) : undefined

          if (debugLogging) {
            console.error('-> Request URL:', url)
            console.error('-> Request Headers:', redactHeaders(headersToObject(options?.headers)))
            console.error('-> Request Body:')
            console.error(inspect(requestBody, { depth: null, colors: process.stderr.isTTY }))
          }
          if (traceFile) {
            appendFileSync(
              traceFile,
              `${JSON.stringify(
                {
                  type: 'request',
                  timestamp: new Date().toISOString(),
                  url,
                  headers: redactHeaders(headersToObject(options?.headers)),
                  body: requestBody,
                },
                null,
                2,
              )}\n`,
            )
          }

          const res = await fetch(url, options)

          if (debugLogging) {
            console.error('<- Response Status:', res.status)
          }

          const contentType = res.headers.get('content-type') || ''
          if (contentType.includes('text/event-stream') && res.body) {
            const [branch, clientStream] = res.body.tee()
            ;(async () => {
              const reader = branch.getReader()
              const decoder = new TextDecoder()
              try {
                let done = false
                while (!done) {
                  const { value, done: d } = await reader.read()
                  done = d
                  if (value) {
                    const text = decoder.decode(value)
                    if (debugLogging) {
                      console.error('<- Stream chunk:', text.replace(/\n/g, '\\n'))
                    }
                    if (traceFile) {
                      for (const line of text.split('\n')) {
                        if (line.startsWith('data:')) {
                          const content = line.slice('data:'.length).trim()
                          if (content) {
                            try {
                              const json = JSON.parse(content)
                              appendFileSync(
                                traceFile,
                                `${JSON.stringify(
                                  {
                                    type: 'response-chunk',
                                    timestamp: new Date().toISOString(),
                                    chunk: json,
                                  },
                                  null,
                                  2,
                                )}\n`,
                              )
                            } catch (_e) {
                              appendFileSync(
                                traceFile,
                                `${JSON.stringify(
                                  {
                                    type: 'response-chunk',
                                    timestamp: new Date().toISOString(),
                                    chunk: content,
                                  },
                                  null,
                                  2,
                                )}\n`,
                              )
                            }
                          }
                        }
                      }
                    }
                  }
                }
              } finally {
                // Ensure the reader is properly closed to prevent memory leaks
                reader.releaseLock()
              }
            })().catch((error) => {
              if (debugLogging) {
                console.error('Stream reading error:', error)
              }
            })
            return new Response(clientStream, {
              headers: res.headers,
              status: res.status,
            })
          }

          const full = await res.text()
          let responseBody: unknown
          try {
            responseBody = JSON.parse(full)
          } catch (_error) {
            // If parsing fails, treat the body as a string (e.g. HTML error page)
            responseBody = full
          }

          if (debugLogging) {
            console.error('<- Response Body:')
            console.error(inspect(responseBody, { depth: null, colors: process.stderr.isTTY }))
          }
          if (traceFile) {
            appendFileSync(
              traceFile,
              `${JSON.stringify(
                {
                  type: 'response',
                  timestamp: new Date().toISOString(),
                  status: res.status,
                  headers: redactHeaders(Object.fromEntries(res.headers.entries())),
                  body: responseBody,
                },
                null,
                2,
              )}\n`,
            )
          }

          return new Response(full, {
            headers: res.headers,
            status: res.status,
          })
        }) as typeof fetch)
      : undefined

  switch (config.provider) {
    case AiProvider.Anthropic: {
      const anthropic = createAnthropic({
        apiKey: config.apiKey,
        baseURL: config.baseUrl,
        fetch: fetchOverride,
        headers: { 'anthropic-beta': INTERLEAVED_THINKING_BETA },
      })
      return anthropic(config.model)
    }

    case AiProvider.DeepSeek: {
      const deepseek = createDeepSeek({
        apiKey: config.apiKey,
        baseURL: config.baseUrl,
        fetch: fetchOverride,
      })
      return deepseek(config.model)
    }

    case AiProvider.OpenRouter: {
      const openrouter = createOpenRouter({
        apiKey: config.apiKey,
        baseURL: config.baseUrl,
        fetch: fetchOverride,
        headers: {
          'HTTP-Referer': 'https://polka.codes',
          'X-Title': 'Polka Codes',
          ...(config.model.startsWith('anthropic/') ? { 'x-anthropic-beta': INTERLEAVED_THINKING_BETA } : {}),
        },
      })
      return openrouter.chat(config.model, {
        usage: { include: true },
      })
    }

    case AiProvider.OpenAI: {
      const openai = createOpenAI({
        apiKey: config.apiKey,
        baseURL: config.baseUrl,
        fetch: fetchOverride,
      })
      return openai(config.model)
    }

    case AiProvider.OpenAICompatible: {
      if (!config.baseUrl) {
        throw new ConfigurationError('OpenAI-compatible providers require a baseUrl')
      }
      const openaiCompatible = createOpenAICompatible({
        apiKey: config.apiKey,
        baseURL: config.baseUrl,
        name: config.name || DEFAULT_OPENAI_COMPATIBLE_NAME,
        fetch: fetchOverride,
      })
      return openaiCompatible(config.model)
    }

    case AiProvider.GoogleVertex: {
      const vertex = createVertex({
        fetch: fetchOverride,
        location: config.location,
        project: config.project,
        googleAuthOptions: {
          keyFile: config.keyFile ? resolve(cwd, config.keyFile) : undefined,
        },
      })
      return vertex(config.model)
    }
    case AiProvider.Google: {
      const google = createGoogleGenerativeAI({
        fetch: fetchOverride,
        apiKey: config.apiKey,
      })
      return google(config.model)
    }
    default:
      throw new ConfigurationError(`Unsupported AI provider: ${String(config.provider)}`)
  }
}
