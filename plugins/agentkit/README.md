# Agentkit for Claude Code and Cursor

Connect to the hosted Agentkit MCP server to work with an Agentkit workspace. The plugin has no executable or install script. You need an Agentkit account and a workspace with an agent. Use a sample workspace when testing a listing.

## Install from GitHub

In Claude Code, run `/plugin install agentkit --marketplace agikits/agentkit-cli`. Alternatively add the marketplace with `/plugin marketplace add agikits/agentkit-cli`, then run `/plugin install agentkit@agentkit-plugins`.

In Cursor, add `https://github.com/agikits/agentkit-cli` as a plugin marketplace, then select Agentkit. If your installation does not support custom marketplaces, use the hosted MCP setup in the linked guide.

## Try the local package

From a terminal, start Claude Code with `claude --plugin-dir /absolute/path/to/plugins/agentkit`, or start Cursor Agent with `cursor-agent --plugin-dir /absolute/path/to/plugins/agentkit`. Use your client's MCP settings to authenticate the Agentkit connection. Review the workspace and permissions in the Agentkit consent screen. Read access is sufficient for the three prompts below.

- Which Agentkit workspace am I connected to?
- List the support agents I can access in this workspace.
- For the first support agent in the list, show the names of its configured knowledge sources.

The package uses https://agentkit.ai/api/mcp. To connect the hosted server directly, see the [MCP setup guide](https://agentkit.ai/docs/developer/mcp). For support, email team@agentkit.ai. Read the [privacy policy](https://agentkit.ai/privacy-policy) before connecting a customer workspace.
