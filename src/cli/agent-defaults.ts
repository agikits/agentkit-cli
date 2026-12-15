import type { Command } from "commander";

import { readConfig, writeConfig } from "../shared/config.js";
import { AGENT_ID, listProjects, loadProject } from "../shared/project.js";

async function defaultAgent() {
  const env = process.env.AGENTKIT_AGENT_ID;
  if (env) return { agent: env, source: "AGENTKIT_AGENT_ID" };
  const { agent } = await readConfig();
  return { agent, source: agent ? "config" : null };
}

function makeProjectOptional(command: Command): void {
  for (const child of command.commands) makeProjectOptional(child);
  const [project, ...tail] = command.registeredArguments;
  if (project?.name() !== "project") return;

  const requiredTail = tail.filter(arg => arg.required);
  const usage = tail.map(arg => arg.required ? `<${arg.name()}>` : `[${arg.name()}]`);
  if (command.createHelp().visibleCommands(command).length) usage.push("[command]");
  command.usage(["[options]", "[project]", ...usage].join(" "));
  // Assign positionals after Commander parses the options. The leading project
  // can be omitted even when later arguments are required.
  for (const arg of command.registeredArguments) arg.required = false;
  command.hook("preAction", async (owner, action) => {
    if (owner !== action) return;
    const args = action.args;
    if (args.length > tail.length) return;

    const { agent: fallback } = await defaultAgent();
    if (args.length < requiredTail.length) throw new Error(`Missing required argument: ${requiredTail[args.length]!.name()}.`);
    if (!fallback) {
      if (!args.length) throw new Error("Provide a project, set AGENTKIT_AGENT_ID, or run agentkit config set agent <id|alias>.");
      if (args.length === requiredTail.length) throw new Error(`Missing required argument: ${requiredTail[args.length - 1]!.name()}.`);
      return;
    }
    // Both layouts can fit when a trailing argument is optional. A known UUID
    // or alias in the first position keeps its meaning as an explicit project.
    const first = args[0];
    if (args.length > requiredTail.length && first && (AGENT_ID.test(first) || (await listProjects()).includes(first))) return;
    action.processedArgs = [fallback, ...args];
  });
}

export function registerAgentDefaults(program: Command, print: (value: unknown) => void): void {
  const config = program.command("config").description("Manage local CLI defaults");
  const checkSetting = (setting: string) => {
    if (setting !== "agent") throw new Error("Only the agent setting is supported.");
  };
  config.command("get <setting>").description("Show the effective default agent, UUID and source")
    .action(async (setting: string) => {
      checkSetting(setting);
      const { agent, source } = await defaultAgent();
      const agentId = agent ? (await loadProject(agent)).agentId : null;
      print({ agent: agent ?? null, agentId, source });
    });
  config.command("unset <setting>").description("Clear the saved default agent without changing environment overrides")
    .action(async (setting: string) => {
      checkSetting(setting);
      const saved = await readConfig();
      delete saved.agent;
      await writeConfig(saved);
      print({ cleared: setting });
    });
  config.command("set <setting> <value>").description("Save a default agent UUID or alias with config set agent")
    .action(async (setting: string, value: string) => {
      checkSetting(setting);
      await loadProject(value);
      await writeConfig({ ...await readConfig(), agent: value });
      print({ agent: value });
    });
  makeProjectOptional(program);
}
