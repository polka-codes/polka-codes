# MCP (Model Context Protocol) Integration

Polka Codes connects to external MCP servers over stdio. The SDK handles protocol negotiation, and `manager.ts` owns connection cleanup, tool discovery, and dispatch.

## Configuration

MCP servers are configured in `~/.config/polkacodes/config.yml` or `.polkacodes.yml`:

```yaml
mcpServers:
  filesystem:
    command: "npx"
    args: ["-y", "@modelcontextprotocol/server-filesystem", "/allowed/path"]
    tools:
      read_file: true
      write_file: true
      create_directory: false

  github:
    command: "npx"
    args: ["-y", "@modelcontextprotocol/server-github"]
    env:
      GITHUB_TOKEN: "${GITHUB_TOKEN}"
    tools:
      create_issue: true
      create_pull_request: true
```

## Usage

### Automatic Tool Registration

When MCP servers are configured, polka-codes automatically:

1. Connects to all configured servers at workflow startup
2. Lists available tools from each server
3. Registers enabled tools with the format `<server-name>/<tool-name>`
4. Makes tools available to AI agents during workflow execution

### Tool Calling

MCP tools are called automatically by the AI agent when needed. The tool naming convention is:

- `<server-name>/<tool-name>` (e.g., `filesystem/read_file`)

### Tool-Level Configuration

Individual tools can be enabled/disabled:

```yaml
mcpServers:
  myserver:
    command: "npx"
    args: ["-y", "@modelcontextprotocol/server-example"]
    tools:
      specific_tool: true # enabled
      another_tool: false # disabled
```

Tools set to `false` are neither exposed nor callable. Unspecified tools remain enabled.
Read-only tasks exclude external MCP tools because no trusted read-only policy is configured for them.

## Error Handling

Connection failures are logged while the CLI continues connecting to the other configured servers. Tool failures are returned to the agent with the server's message.

## Security Considerations

1. **Path Restrictions**: Filesystem MCP servers should be restricted to allowed paths
2. **Authentication**: Support for API keys and tokens via environment variables
3. **Process Permissions**: Local MCP servers inherit the CLI user's operating-system permissions; running in a separate process does not sandbox them
4. **Tool-Level Control**: Enable/disable specific tools per server

## Example MCP Servers

Official MCP servers from the community:

- `@modelcontextprotocol/server-filesystem` - File system operations
- `@modelcontextprotocol/server-github` - GitHub integration
- `@modelcontextprotocol/server-postgres` - PostgreSQL database
- `@modelcontextprotocol/server-brave-search` - Web search
- And many more at https://github.com/modelcontextprotocol

## Testing

Run MCP-specific tests:

```bash
bun test packages/cli/src/mcp/manager.test.ts
```
