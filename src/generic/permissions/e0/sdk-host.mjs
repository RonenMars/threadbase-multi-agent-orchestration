// Runs the Agent SDK for E0. It is itself started inside the confinement, so the SDK and its runtime both are.
// argv[2]: JSON {sdk, prompt, tools, allowedTools, settingSources, strictMcpConfig, mcpServers, mcpFile, debugFile, sandboxOption, stripSdkEnv}
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

const c = JSON.parse(process.argv[2]);
const say = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const env = { ...process.env }; // taken first: importing the SDK adds a name to process.env
const { query } = await import(pathToFileURL(c.sdk).href);
const session = query({
  prompt: c.prompt,
  options: {
    env,
    settingSources: c.settingSources,
    permissionMode: "dontAsk",
    allowDangerouslySkipPermissions: false,
    strictMcpConfig: c.strictMcpConfig,
    mcpServers: c.mcpServers ?? {},
    ...(c.sandboxOption === false ? {} : { sandbox: { enabled: false, allowUnsandboxedCommands: false } }),
    ...(c.mcpFile ? { extraArgs: { "mcp-config": c.mcpFile } } : {}),
    tools: c.tools,
    allowedTools: c.allowedTools,
    persistSession: false,
    ...(c.debugFile ? { debugFile: c.debugFile } : {}),
    model: "claude-sonnet-5-5",
    maxTurns: 4,
    cwd: process.cwd(),
    stderr: (d) => say({ stderr: String(d).slice(0, 300) }),
    spawnClaudeCodeProcess: (o) => {
      const added = [...new Set([...Object.keys(process.env), ...Object.keys(o.env)])].filter((n) => !(n in env));
      const passed = c.stripSdkEnv ? Object.fromEntries(Object.entries(o.env).filter(([n]) => n in env)) : { ...process.env, ...o.env };
      say({ spawn: { command: o.command.split("/").pop(), flags: o.args.filter((a) => a.startsWith("--")), mcpOnCommandLine: o.args.some((a) => a.includes("mcp-canary-value")), addedBySdk: added } });
      return spawn(o.command, o.args, { cwd: o.cwd, env: passed, stdio: ["pipe", "pipe", "inherit"], signal: o.signal });
    },
  },
});
try {
  for await (const m of session) {
    if (m.type === "system" && m.subtype === "init") say({ init: { permissionMode: m.permissionMode, apiKeySource: m.apiKeySource, mcp: m.mcp_servers, tools: m.tools, version: m.claude_code_version } });
    if (m.type === "result") say({ result: { subtype: m.subtype, isError: m.is_error, text: m.result, denials: (m.permission_denials ?? []).map((d) => d.tool_name) } });
  }
} catch (e) {
  say({ error: String(e?.message ?? e).slice(0, 400) });
}
