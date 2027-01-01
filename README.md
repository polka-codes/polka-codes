# Polka Codes - AI-Powered Coding Assistant

[![CI](https://github.com/polka-codes/polka-codes/actions/workflows/ci.yml/badge.svg)](https://github.com/polka-codes/polka-codes/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@polka-codes/cli.svg)](https://www.npmjs.com/package/@polka-codes/cli)
[![npm downloads](https://img.shields.io/npm/dm/@polka-codes/cli.svg)](https://www.npmjs.com/package/@polka-codes/cli)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL%203.0-blue.svg)](LICENSE)
[![Bun Version](https://img.shields.io/badge/Bun-v1.5.0+-brightgreen)](https://bun.sh)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.0+-blue)](https://www.typescriptlang.org)

> **Note**
> This project is under active development. APIs and features may evolve, but we strive to maintain backward compatibility when possible.

Polka Codes is a powerful TypeScript-based AI coding assistant framework that helps developers with task planning, code generation, and more. It uses natural language interactions, a multi-agent system, a command-line interface, and seamless GitHub integration to streamline your development workflow.

## ✨ Features

- 📝 **Task Planning**: Create detailed implementation plans for your tasks using the `plan` command
- 💻 **Code Generation**: Implement features from a plan or a simple description with the `code` command
- 🐛 **Automated Debugging**: Automatically fix failing tests or commands with the `fix` command
- 🔍 **Code Review**: Get AI-powered feedback on your pull requests and local changes with automatic fix application
- 🤖 **AI-Assisted Git Workflow**: Generate commit messages and create pull requests with the `commit` and `pr` commands
- 💾 **Agent State**: Keep a local record of tasks and outcomes from agent runs
- 🎯 **Custom Scripts**: Define and execute custom TypeScript scripts and shell commands with the `run` and `init` commands
- 🤝 **Multi-Agent System**: Specialized AI agents (Architect, Coder, etc.) collaborate on complex tasks
- 🔧 **Simple Setup**: Quickly initialize your project configuration with `init`
- 🔄 **GitHub Integration**: GitHub Actions integration for PR/issue mentions
- 📦 **Extensible Architecture**: Modular design for adding AI providers, tools, and agents
- ⚡ **Type Safety**: Fully typed with TypeScript for better DX
- 🧪 **Thoroughly Tested**: 800+ tests using `bun:test` with snapshot testing
- 🤖 **Multiple AI Providers**: Anthropic Claude, Google Vertex, DeepSeek, OpenAI, OpenRouter, Ollama
- 🔌 **MCP Support**: Consume tools from external MCP servers and expose workflows via MCP server
- 🚀 **Auto-Fix**: Automatically detect and fix lint/type errors after code changes

## Quick Start

### Installation

The published CLI runs on Node.js 24.15 or later in the 24.x line, or Node.js 26 and later.

```bash
# Install globally using npm
npm install -g @polka-codes/cli

# Or run directly using npx
npx @polka-codes/cli "your task description"
```

### Example Workflow

Here's an example of a typical development workflow using Polka Codes:

```bash
# 1. Create a detailed implementation plan for a task
polka plan --plan-file auth.plan.md "Implement JWT-based auth"

# 2. Implement the feature based on the plan
polka code --file auth.plan.md

# 3. Fix any issues that arise (e.g., failing tests)
polka fix "bun test"

# 4. Commit your changes with an AI-generated message
polka commit -a

# 5. Create a pull request
polka pr
```

## Code Review

The `review` command provides AI-powered code reviews for your projects. It can be used to review GitHub pull requests or local changes. The command can also attempt to automatically fix the issues it finds. Use `--loop <count>` to apply fixes between reviews and check the working tree against the original base. If the final review still finds issues, the command reports them and exits with status 1.

### Reviewing Pull Requests

To review a pull request, use the `--pr` option with the pull request number. This feature requires the [GitHub CLI](https://cli.github.com/) (`gh`) to be installed and authenticated.

```bash
# Review a pull request by number
polka review --pr 123

# Run up to three reviews, applying feedback between reviews
polka review --pr 123 --loop 3
```

### Reviewing Local Changes

To review local changes, run the `review` command without any arguments. It will automatically detect changes in the following order:

1. Staged changes (`git diff --staged`)
2. Unstaged changes (`git diff`)
3. Untracked files

With a clean working tree, review compares the current branch with the repository's default branch. Use `--range` to choose the comparison explicitly.

```bash
# Review staged or unstaged changes
polka review

# Review and apply feedback
polka review --yes
```

### JSON Output

For programmatic use, you can get the review in JSON format by adding the `--json` flag.

```bash
polka review --json
```

For more information, see the [CLI README](packages/cli/README.md).

## Custom Scripts

Polka Codes supports defining and executing custom automation scripts in your `.polkacodes.yml` configuration file. This allows you to create reusable TypeScript scripts and shell commands for common development tasks.

### Script Types

You can define four types of scripts:

1. **Simple Shell Command**: A quick one-liner
2. **Command with Description**: A shell command with metadata
3. **TypeScript Script**: An in-process TypeScript file with full access to Polka Codes APIs
4. **Workflow Script**: A reference to a workflow YAML file

### Configuration

Add scripts to your `.polkacodes.yml`:

```yaml
scripts:
  # Simple shell command
  test: bun test

  # Command with description
  lint:
    command: bun run lint
    description: Run linter

  # TypeScript script
  deploy:
    script: .polka-scripts/deploy.ts
    description: Deploy to production
    timeout: 300000 # 5 minutes
    permissions:
      fs: write
      network: true

  # YAML workflow with a default input
  inspect:
    workflow: examples/planner.yml
    input:
      task: Inspect the project setup
```

### Running Scripts

```bash
# List all available scripts
polka run --list

# Run a specific script
polka run deploy

# Run with arguments
polka run deploy -- --production --force

# Quick execution - runs script directly
polka test  # Runs the 'test' script
```

### Running YAML workflows

Run a named definition from a file. The positional argument sets `input.task` and overrides the configured task when running a script.

```bash
polka workflow -f examples/planner.yml "Add user authentication"
polka run inspect -- "Check the build configuration"
```

Each file contains one named definition. If you have a legacy `workflows:` map, split its entries into separate files, rewrite their steps using the syntax below and select a file with `-f`. The `-w` selector and the legacy dynamic workflow exports from `@polka-codes/core` have been removed.

Save this example as `inspect.yml` and run `polka workflow -f inspect.yml "Find the CLI entry point"`.

```yaml
name: inspect
input: { task: string }
tools: [listFiles, searchFiles, readFile]
steps:
  - prompt: Locate the code requested in input.task. Report the file path and explain the relevant behavior.
    output: { path: string, explanation: string }
return: $
```

- Prompts start with the workflow's tool list, empty by default. A prompt can narrow that list. Direct `tool` steps invoke registered CLI tools separately. Review workflow files before running them, especially with `--yes`.
- Pass values explicitly. The agent receives workflow arguments as `input`, step input as `extra` and additional context as `context`. Use `return` to print a final value.
- Call `repo/check` to load a sibling file named `check` with the same extension and declared name. Native calls are `system/plan`, `system/fix`, `system/review`, `system/commit` and `system/create-pr`.
- The CLI runs one operation at a time. Expressions support property reads, strict equality, numeric comparisons, addition, subtraction and logical operators. Scripts, arbitrary JavaScript, hooks, skill, model or effort overrides, and standalone `command`, `context` and `approve` steps are unsupported.
- The CLI uses your configured provider. Run without `--yes` for interactive questions or to decide whether to extend a loop at its limit.

See the [workflow language](packages/workflow/README.md) and [examples](examples/).

#### Review a diff with multiple models

Add an ordered list to `.polkacodes.yml` alongside your usual command model. Use model IDs available through your providers. Each entry takes a required `model`, an optional `provider` (defaults to `defaultProvider`) and optional `parameters`. Keep credentials in provider configuration or environment variables.

```yaml
modelTiers:
  advanced:
    - { provider: openai, model: gpt-5 }
    - { provider: anthropic, model: claude-sonnet-4-20250514 }
    - { provider: google, model: gemini-2.5-pro }
```

Run the [collaborative review example](examples/collaborative-review.yml) on staged changes. Check the diff first because every selected provider and the synthesis model receive it.

```bash
polka workflow -f examples/collaborative-review.yml "$(git diff --cached)"
```

The CLI runs up to three independent reviews one at a time, keeping the first occurrence of each provider and model pair. One or two reviewers also work. The ordinary workflow model then checks the ordered reports against the diff. All calls share the run's usage limits. A missing or empty tier fails with the configuration key to set.

Workflows can request `lite`, `standard`, `advanced` or `vision` with `each: { models: advanced, limit: 3 }`. Child workflows and native calls inherit the selected model inside the loop.

### Creating TypeScript Scripts

Generate a new script template:

```bash
polka init script my-script
```

This creates `.polka-scripts/my-script.ts` with a template:

```typescript
import { code, commit } from '@polka-codes/cli'

export async function main(args: string[]) {
  console.log('Running script: my-script')
  console.log('Arguments:', args)

  // Your automation here
  // await code({ task: 'Add feature', interactive: false })
  // await commit({ all: true, context: 'Feature complete' })

  console.log('Script completed successfully')
}

if (import.meta.main) {
  main(process.argv.slice(2))
}
```

### Script Permissions

TypeScript scripts support declaring permissions (currently advisory for future sandboxing):

```yaml
scripts:
  risky-script:
    script: .polka-scripts/risky.ts
    permissions:
      fs: write # read, write, or none
      network: true # true or false
      subprocess: true # true or false
    timeout: 60000 # Execution timeout in milliseconds
    memory: 512 # Memory limit in MB (64-8192)
```

**Important**: TypeScript scripts currently run in-process with full permissions. Permission declarations are advisory only for future sandboxing implementation.

### Built-in Commands

The following command names are reserved and cannot be used for custom scripts:

- `code`, `commit`, `pr`, `review`, `fix`, `plan`, `task`, `workflow`, `run`, `init`, `agent`, `mcp-server`, `memory`, `meta`, `skills`

## Agent State

The experimental `polka agent` command saves the latest session, task queue, and metrics in `.polka/agent-state/agent-state.json`. Metrics count tasks that started execution and exclude blocked tasks. Stopping the agent records running tasks as cancelled and keeps pending tasks in the queue. Only completed and failed tasks contribute to success rate and average duration. Successful task history is stored separately in `.polka/agent-state/task-history.json`.

## MCP Integration

Polka Codes supports the [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) for both consuming external tools and exposing your own workflows as MCP tools.

### Consuming MCP Tools

You can configure external MCP servers in your `.polkacodes.yml` to make their tools available to AI agents:

```yaml
mcpServers:
  filesystem:
    command: npx
    args: ["-y", "@modelcontextprotocol/server-filesystem", "/allowed/path"]
    tools:
      read_file: true
      write_file: true
    # Optionally configure specific AI provider for tools
    # provider: anthropic
    # model: claude-3-5-sonnet-20241022

  database:
    command: /path/to/custom-server
    env:
      DATABASE_URL: "postgresql://..."
```

When MCP servers are configured, their tools are automatically exposed to AI agents in the `code`, `fix`, `plan`, and `task` workflows. Tools are named with the pattern `{serverName}/{toolName}` (e.g., `filesystem/read_file`).

### Exposing Workflows via MCP Server

Polka Codes can run as an MCP server, exposing your high-level workflows to Claude Code.

Start the MCP server:

```bash
polka mcp-server
```

The server exposes these workflow tools:

- `code`: Execute coding tasks
- `review`: Review code changes
- `plan`: Create implementation plans
- `fix`: Fix failing tests or commands
- `commit`: Generate commit messages

**Configuration with Claude Code:**

Add the MCP server to your Claude Code configuration:

```bash
claude mcp add polka polka mcp-server
```

Or manually edit `~/.claude/config.json`:

```json
{
  "mcpServers": {
    "polka": {
      "command": "polka",
      "args": ["mcp-server"]
    }
  }
}
```

For detailed MCP usage instructions and configuration options, see [MCP_GUIDE.md](MCP_GUIDE.md).

## Project Structure

The project is organized as a monorepo with the following packages:

| Package                              | Description                                              |
| ------------------------------------ | -------------------------------------------------------- |
| [`core`](/packages/core)             | Core AI services, agent implementations, and tooling.    |
| [`cli`](/packages/cli)               | Command-line interface for interacting with AI services. |
| [`cli-shared`](/packages/cli-shared) | Shared utilities and types for CLI packages.             |
| [`github`](/packages/github)         | GitHub integration, including the GitHub Action.         |
| [`runner`](/packages/runner)         | Service for running agents and managing tasks.           |

### Runner Authentication

Install `@polka-codes/runner@latest` and run it inside a GitHub Actions job with job-level permissions:

```yaml
permissions:
  contents: read
  id-token: write
```

The runner takes the connection details supplied by the app:

```bash
polka-runner --task-id "$TASK_ID" --session-token "$SESSION_TOKEN" --api "$API_URL"
```

The runner requests a fresh GitHub Actions OIDC token for each WebSocket connection, including reconnects. The receiving app must verify that token together with the task-scoped session token before accepting the connection. GitHub-hosted and self-hosted Actions jobs are supported; no OIDC token option or additional secret is needed. An independently supplied `GITHUB_TOKEN` remains available to commands and is not used for runner authentication.

Missing OIDC credentials, failed token acquisition, and authentication rejection fail the job. Token expiry does not interrupt an established connection.

### Runner Command Responses

For `pending_tools` batches containing only `executeCommand` requests, each `pending_tools_response.responses[].response` is `{ stdout, stderr, exitCode }`. Exit code `0` means success, a nonzero code means failure, and `null` marks a command skipped after an earlier failure. Custom runner consumers must read these fields instead of parsing the old text-content arrays. Mixed-tool batches retain their existing content response format.

Signal-terminated commands fail. The runner exits nonzero after a failed command batch or a terminal protocol error; a server policy rejection (WebSocket code 1008) is terminal.

## Getting Started

### Prerequisites

- [Bun](https://bun.sh/) 1.5.0 or later for development, testing, and builds
- [Node.js](https://nodejs.org/) 24.15+ on the 24.x line or 26+ for the packaged CLI
- [ripgrep](https://github.com/BurntSushi/ripgrep#installation) (required for the file search tool)

### Development Setup

```bash
# Clone the repository
git clone https://github.com/polka-codes/polka-codes.git
cd polka-codes

# Install dependencies
bun install
```

### Available Scripts

- `bun build`: Build all packages.
- `bun lint`: Check for linting and formatting errors.
- `bun fix`: Automatically fix linting and formatting issues.
- `bun check`: Run type checking and linting.
- `bun typecheck`: Run type checking only.
- `bun test`: Run tests across all packages.
- `bun clean`: Remove build artifacts.
- `bun cli`: Run the CLI in development mode.
- `bun pr`: A shortcut for `bun cli pr`.
- `bun commit`: A shortcut for `bun cli commit`.
- `bun codegen`: Generate GraphQL types for the GitHub package.

## Contributing

If you're contributing to this project, please refer to [AGENTS.md](AGENTS.md) for:

- Comprehensive project architecture and workflow system documentation
- Code conventions and development guidelines
- Tool system patterns and multi-agent architecture
- Important implementation notes

## Configuration

A [`.polkacodes.yml`](.polkacodes.yml) configuration file can be used to customize the behavior of polka-codes. An example configuration file is provided in the repository as [`example.polkacodes.yml`](example.polkacodes.yml).

For detailed configuration options, refer to the example file, which includes comprehensive comments for each setting.

### Configuration Overrides

Later configuration files replace each named script definition in full, including when both definitions use the same script type. Repeat any timeout, input, or other options you want to retain. Argument and option arrays also replace inherited arrays; `rules` and `excludeFiles` remain additive, and provider objects support partial overrides.

### Shared Memory

Memory writes persist inside transactions. `SQLiteMemoryStore.close()` releases its snapshot; the legacy boolean argument remains accepted and has no effect.

Finish older CLI and runner sessions sharing a memory database before upgrading: lock ownership now uses an atomically published `.lock` directory. The database format is unchanged. Old malformed lock files receive a 30-second grace period before recovery, and live owners retain their locks. Retired lock records are kept to protect against delayed recovery attempts.

### Tool Format

You can specify the format for tool integration using the `toolFormat` option in your `.polkacodes.yml` file. This setting determines how the AI model interacts with the available tools.

-   **`native`**: Uses the model's native tool-use capabilities via the Vercel AI SDK. More efficient and leads to better results, but not supported by all models. Check your model provider's documentation for compatibility.

-   **`polka-codes`** (default): Uses a custom XML-based format for tool calls. Designed to be compatible with a wide range of models but may consume more tokens compared to the `native` format.

You can set the `toolFormat` globally or for specific agents or commands.

Example:

```yaml
# .polkacodes.yml
toolFormat: "native"
```

## Environment Variables

The following environment variables can be used to configure Polka Codes. Note that command line options take precedence over environment variables, which in turn take precedence over the configuration file.

| Variable             | Description                                                           |
| -------------------- | --------------------------------------------------------------------- |
| `POLKA_API_PROVIDER` | Specify the default AI service provider.                              |
| `POLKA_MODEL`        | Specify the default AI model to use.                                  |
| `POLKA_API_KEY`      | Default API key for the selected provider.                            |
| `POLKA_BASE_URL`     | Base URL for the selected provider, including OpenAI-compatible APIs. |
| `POLKA_BUDGET`       | Set the workflow budget in USD (default 10). Use 0 to disable it.     |
| `ANTHROPIC_API_KEY`  | API key for Anthropic Claude service.                                 |
| `OPENROUTER_API_KEY` | API key for OpenRouter service.                                       |
| `DEEPSEEK_API_KEY`   | API key for DeepSeek service.                                         |

When a provider omits the cost and token rates are unavailable, the CLI reports the known subtotal and marks the total as unknown. With a budget enabled, the next model request stops. To run with a budget, add the provider and model shown in the error under `prices` in `.polkacodes.yml`. Set `inputPrice` and `outputPrice` in USD per million tokens. Use explicit zeros for a free model.

When a provider supplies a request cost, the CLI uses it. Otherwise, it uses configured rates or infers list prices from a known model ID such as `gpt-6.2-sol` or `openai/gpt-6.2-sol`. When you set both input and output rates, omitted cache rates default to zero. For OpenAI-compatible gateways, set shared rates under `prices.openai-compatible` or more specific rates under the configured gateway name. List-price estimates use standard text rates and can differ from provider billing for long contexts, processing tiers, or discounts.

## License

This project is licensed under the [AGPL-3.0 License](LICENSE).

## Credits

This project is heavily inspired by the [Cline](https://github.com/cline/cline) project.

---

_Generated by polka.codes_
