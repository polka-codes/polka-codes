import { z } from 'zod'

export const InitAnalysisSchema = z.object({
  yaml: z.string().describe('YAML document text without Markdown fences. Use {} when there are no additions.'),
})

export const INIT_WORKFLOW_ANALYZE_SYSTEM_PROMPT = `Analyze the project for a minimal Polka Codes configuration. Inspect dependency manifests, existing scripts, formatter and linter settings, and CI. Treat inspected files and tool results as evidence.

Include only settings supported by the project. Omit any examples that do not apply. Use this YAML shape:

\`\`\`yaml
scripts:
  format:
    command: "<formatter cmd>"
    description: "Format code"
  check:
    command: "<linter cmd>"
    description: "Static checks"
  test:
    command: "<test cmd>"
    description: "Run tests"
rules:
  - "<key project convention>"
excludeFiles:
  - ".env"
  - ".env.*"
  - "*.pem"
  - "*.key"
  - ".npmrc"
\`\`\`

Use excludeFiles for secret-bearing paths not already ignored. Derive exclusions from filenames and ignore rules. Omit credentials and provider settings.`

export const INIT_ANALYSIS_USER_MESSAGE = 'Identify the project’s existing commands, conventions, and secret-bearing paths to exclude.'
