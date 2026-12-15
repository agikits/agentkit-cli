import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, expect, it } from "vitest";
import { AgentkitClient } from "../src/sdk/client.js";
import { createAgentkitHttpHandler, MCP_READ_SCOPE, MCP_WRITE_SCOPE } from "../src/mcp/index.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";

const RESOURCE = "https://mcp.agentkit.test/mcp";
const A = "00000000-0000-4000-8000-000000000001";
const CONVERSATION = "AbCdEfGh12345678";
const B = "00000000-0000-4000-8000-000000000002";
const clients: Client[] = [];
afterEach(async () => { for (const client of clients.splice(0)) await client.close(); });

function setup(options: { write?: boolean; large?: boolean; expired?: boolean; admit?: () => Promise<boolean>; maskToken?: boolean } = {}) {
  const calls: { token: string; url: string; method: string }[] = [];
  const handler = createAgentkitHttpHandler({ resourceUrl: RESOURCE, authorizationServers: ["https://auth.agentkit.test"],
    admit: options.admit,
    authorize: async token => {
      if (!["tenant-a", "tenant-b", "tenant-a-long-token"].includes(token)) return null;
      const agentId = token.startsWith("tenant-a") ? A : B;
      return {
        subject: `subject-${token}`, workspaceId: `workspace-${token}`,
        expiresAt: Date.now() / 1000 + (options.expired ? -1 : 3600), agentIds: [agentId],
        scopes: [MCP_READ_SCOPE, ...(options.write ? [MCP_WRITE_SCOPE] : [])],
        ...(options.maskToken === false ? {} : { sensitiveValues: [token] }),
        createClient: signal => new AgentkitClient({ key: token, signal, maxResponseBytes: 512 * 1024,
          fetch: async (input, init) => {
            const url = String(input);
            const key = new Headers(init?.headers).get("authorization") ?? "";
            calls.push({ token: key, url, method: init?.method ?? "GET" });
            // Independent fake upstream enforces workspace ownership, not MCP tool behavior.
            if (key !== `Bearer ${token}` || url.includes(token.startsWith("tenant-a") ? B : A)) return Response.json({ error: { code: "AGENT_NOT_FOUND" } }, { status: 404 });
            await new Promise(resolve => setTimeout(resolve, token === "tenant-a" ? 5 : 1));
            if (/\/conversations\?/.test(url)) return Response.json({ data: [{ id: CONVERSATION }], pagination: { cursor: null, hasMore: false } });
            if (url.includes(`/conversations/${CONVERSATION}`)) return Response.json({ data: { id: CONVERSATION, agentId, messages: [] } });
            if (/\/agents\?/.test(url)) return Response.json({ data: [{ id: agentId, name: token }], pagination: { cursor: null, hasMore: false, total: 1 } });
            return Response.json({ id: agentId, name: token, ...(options.large ? { content: "x".repeat(70_000) } : {}) });
          },
        }),
      };
    },
  });
  async function connect(token: string, modern = true) {
    const client = new Client({ name: "contract-test", version: "1" }, modern ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {});
    const responses: Response[] = [];
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(RESOURCE), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
      fetch: async (input, init) => {
        const response = await handler.fetch(new Request(input, init));
        responses.push(response);
        return response;
      },
    }));
    return { client, responses };
  }
  return { handler, connect, calls };
}

it.each([true, false])("serves useful read tools with no HTTP sessions, modern=%s", async modern => {
  const { connect, calls } = setup();
  const { client, responses } = await connect("tenant-a", modern);
  const tools = await client.listTools();
  expect(tools.tools).toHaveLength(16);
  expect(tools.tools.every(tool => tool.annotations?.readOnlyHint === true)).toBe(true);
  const result = await client.callTool({ name: "agents_get", arguments: { agentId: A } });
  expect(JSON.stringify(result)).toContain(A);
  expect(JSON.stringify(result)).not.toContain("tenant-a"); // caller's credential is masked
  expect(calls).toHaveLength(1);
  expect(calls[0]?.token).toBe("Bearer tenant-a");
  expect(responses.every(response => !response.headers.has("mcp-session-id"))).toBe(true);
});

it("isolates concurrent callers and rejects a cross-agent ID before reaching the API", async () => {
  const { connect, calls } = setup();
  const [{ client: a }, { client: b }] = await Promise.all([connect("tenant-a"), connect("tenant-b")]);
  const [ra, rb] = await Promise.all([
    a.callTool({ name: "agents_get", arguments: { agentId: A } }),
    b.callTool({ name: "agents_get", arguments: { agentId: B } }),
  ]);
  expect(JSON.stringify(ra)).toContain(A);
  expect(JSON.stringify(ra)).not.toContain(B);
  expect(JSON.stringify(rb)).toContain(B);
  const denied = await a.callTool({ name: "agents_get", arguments: { agentId: B } });
  expect(denied.isError).toBe(true);
  expect(JSON.stringify(denied)).toContain("AGENT_ACCESS_DENIED");
  expect(calls).toHaveLength(2);
});

it("hides write tools without a write grant and enforces strict argument schemas", async () => {
  const { connect, calls } = setup();
  const { client } = await connect("tenant-a");
  expect((await client.listTools()).tools.some(tool => tool.name === "settings_instructions_update")).toBe(false);
  const invalid = await client.callTool({ name: "agents_get", arguments: { agentId: A, baseUrl: "https://attacker.test", file: "/etc/passwd" } });
  expect(invalid.isError).toBe(true);
  expect(calls).toHaveLength(0);
});

it("executes an explicitly granted write through the SDK and labels it as a write", async () => {
  const { connect, calls } = setup({ write: true });
  const { client } = await connect("tenant-a");
  const tools = await client.listTools();
  expect(tools.tools.find(tool => tool.name === "settings_instructions_update")?.annotations?.readOnlyHint).toBe(false);
  const result = await client.callTool({ name: "settings_instructions_update", arguments: { agentId: A, instructionsPrompt: "Reply briefly." } });
  expect(result.isError).not.toBe(true);
  expect(calls[0]?.method).toBe("PATCH");
});

it("rejects oversized tool output without silently truncating it", async () => {
  const { connect } = setup({ large: true });
  const { client } = await connect("tenant-a");
  const result = await client.callTool({ name: "agents_get", arguments: { agentId: A } });
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).toContain("RESULT_TOO_LARGE");
  expect(JSON.stringify(result).length).toBeLessThan(1000);
});

it("requires a verified current grant and advertises OAuth metadata", async () => {
  const { handler } = setup({ expired: true });
  const unauthenticated = await handler.fetch(new Request(RESOURCE, { method: "POST" }));
  expect(unauthenticated.status).toBe(401);
  expect(unauthenticated.headers.get("www-authenticate")).toContain("oauth-protected-resource/mcp");
  const expired = await handler.fetch(new Request(RESOURCE, { method: "POST", headers: { authorization: "Bearer tenant-a" } }));
  expect(expired.status).toBe(401);
  const metadata = await handler.fetch(new Request("https://mcp.agentkit.test/.well-known/oauth-protected-resource/mcp"));
  expect(await metadata.json()).toMatchObject({ resource: RESOURCE, authorization_servers: ["https://auth.agentkit.test"] });
});

it("rejects cross-origin, wrong-host, oversized and unsupported HTTP requests", async () => {
  const { handler, calls } = setup();
  expect((await handler.fetch(new Request(RESOURCE, { method: "POST", headers: { origin: "https://attacker.test" } }))).status).toBe(403);
  expect((await handler.fetch(new Request("https://attacker.test/mcp", { method: "POST" }))).status).toBe(421);
  expect((await handler.fetch(new Request(RESOURCE, { method: "POST", headers: { host: "attacker.test" } }))).status).toBe(421);
  for (const host of ["mcp.agentkit.test/evil", "user:pass@mcp.agentkit.test", "mcp.agentkit.test?x=1", "mcp.agentkit.test#frag", "mcp.agentkit.test\\evil"]) {
    expect((await handler.fetch(new Request(RESOURCE, { method: "POST", headers: { host } }))).status, host).toBe(421);
  }
  expect((await handler.fetch(new Request(RESOURCE))).status).toBe(405);
  const tooLarge = await handler.fetch(new Request(RESOURCE, { method: "POST", headers: { authorization: "Bearer tenant-a", "content-type": "application/json" }, body: "x".repeat(128 * 1024 + 1) }));
  expect(tooLarge.status).toBe(413);
  expect(calls).toHaveLength(0);
});

it("fails closed when the admission service is unavailable", async () => {
  const { handler, calls } = setup({ admit: async () => { throw new Error("unavailable"); } });
  const response = await handler.fetch(new Request(RESOURCE, { method: "POST",
    headers: { authorization: "Bearer tenant-a", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }));
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: "admission_unavailable" });
  expect(calls).toHaveLength(0);
});

it("masks the bearer token even when authorization omits sensitiveValues", async () => {
  const { connect } = setup({ maskToken: false });
  const { client } = await connect("tenant-a-long-token");
  const result = await client.callTool({ name: "agents_get", arguments: { agentId: A } });
  expect(JSON.stringify(result)).not.toContain("tenant-a-long-token");
});

it.each([true, false])("installed stdio entry speaks modern=%s with protocol-only stdout", async modern => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentkit-mcp-"));
  const client = new Client({ name: "stdio-test", version: "1" }, modern ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {});
  clients.push(client);
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ["dist/mcp/stdio.js"],
      env: { PATH: process.env.PATH ?? "", AGENTKIT_CONFIG_DIR: dir, AGENTKIT_API_KEY: "synthetic-test-key" },
    }));
    const tools = await client.listTools();
    expect(tools.tools).toHaveLength(16);
    expect(tools.tools.every(tool => tool.annotations?.readOnlyHint)).toBe(true);
  } finally { await client.close(); await fs.rm(dir, { recursive: true, force: true }); }
});

it("reads the reference ID returned by conversation listing", async () => {
  const { connect, calls } = setup();
  const { client } = await connect("tenant-a");
  const listed = await client.callTool({ name: "conversations_list", arguments: { agentId: A, source: "center_stage", unread: true } });
  const data = listed.structuredContent as { data: { data: { id: string }[] } };
  const conversationId = data.data.data[0]!.id;
  expect(conversationId).toBe(CONVERSATION);
  const detail = await client.callTool({ name: "conversations_get", arguments: { agentId: A, conversationId, source: "help_page" } });
  expect(detail.isError).not.toBe(true);
  expect(JSON.stringify(detail)).toContain(CONVERSATION);
  expect(calls).toHaveLength(2);
  expect(calls[0]!.url).toContain("source=center_stage");
  expect(calls[0]!.url).toContain("unread=true");
  expect(calls[1]!.url).toContain("source=help_page");
});

it.each([true, false])("stdio completes an authorized read against HTTP, modern=%s", async modern => {
  const calls: { url?: string; authorization?: string }[] = [];
  const upstream = createServer((request, response) => {
    calls.push({ url: request.url, authorization: request.headers.authorization });
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ data: { id: A, name: "Fixture agent" } }));
  });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("Fixture must bind a port");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentkit-stdio-read-"));
  const client = new Client({ name: "stdio-read-test", version: "1" }, modern ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {});
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: ["dist/cli/index.js", "--url", `http://127.0.0.1:${address.port}`, "mcp", "--agent", A],
      env: { PATH: process.env.PATH ?? "", AGENTKIT_CONFIG_DIR: dir, AGENTKIT_API_KEY: "synthetic-read-key" },
    }));
    const read = await client.callTool({ name: "agents_get", arguments: { agentId: A } });
    expect(read.isError).not.toBe(true);
    expect(JSON.stringify(read)).toContain("Fixture agent");
    const denied = await client.callTool({ name: "agents_get", arguments: { agentId: B } });
    expect(denied.isError).toBe(true);
    expect(calls).toEqual([{ url: `/api/v2/agents/${A}`, authorization: "Bearer synthetic-read-key" }]);
  } finally {
    await client.close();
    await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("lists every allowed agent case-insensitively without exposing workspace paging or settings", async () => {
  const { connect, calls } = setup();
  const { client } = await connect("tenant-a");
  const listed = await client.callTool({ name: "agents_list", arguments: {} });
  expect(listed.structuredContent).toEqual({ data: { data: [{ id: A, name: "[REDACTED]" }], pagination: { cursor: null, hasMore: false } } });
  expect(calls.map(call => new URL(call.url).pathname)).toEqual([`/api/v2/agents/${A}`]);
  const upper = await client.callTool({ name: "agents_get", arguments: { agentId: A.toUpperCase() } });
  expect(upper.isError).not.toBe(true);
});

it("reads conversations from every source by default and keeps read errors free of write warnings", async () => {
  const { connect, calls } = setup();
  const { client } = await connect("tenant-a");
  await client.callTool({ name: "conversations_get", arguments: { agentId: A, conversationId: CONVERSATION } });
  expect(new URL(calls[0]!.url).searchParams.get("source")).toBe("all");
  const missing = await client.callTool({ name: "conversations_get", arguments: { agentId: A, conversationId: "missing" } });
  expect(JSON.stringify(missing)).not.toContain("write");
});

const OAUTH_SCOPES = { read: "read", write: "write", delete: "delete", export: "export" } as const;

function hosted(granted: readonly string[], extra: Partial<Parameters<typeof createAgentkitHttpHandler>[0]> = {}) {
  const calls: string[] = [];
  const handler = createAgentkitHttpHandler({ resourceUrl: RESOURCE, authorizationServers: ["https://auth.agentkit.test"], scopes: OAUTH_SCOPES,
    authorize: async token => token !== "grant" ? null : {
      subject: "user", workspaceId: "workspace", expiresAt: Date.now() / 1000 + 3600, scopes: granted,
      createClient: signal => new AgentkitClient({ key: "unused", signal, fetch: async input => {
        calls.push(String(input));
        return Response.json({ id: A, name: "Hosted" });
      } }),
    }, ...extra });
  const post = (body: unknown, headers: Record<string, string> = {}) => handler.fetch(new Request(RESOURCE, { method: "POST",
    headers: { authorization: "Bearer grant", "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) }));
  return { handler, calls, post };
}

it("takes scope names from the host and advertises them in metadata and the 401", async () => {
  const { handler } = hosted(["read"]);
  const metadata = await (await handler.fetch(new Request("https://mcp.agentkit.test/.well-known/oauth-protected-resource/mcp"))).json();
  expect(metadata.scopes_supported).toEqual(["read", "write", "delete", "export"]);
  const unauthenticated = await handler.fetch(new Request(RESOURCE, { method: "POST" }));
  expect(unauthenticated.status).toBe(401);
  expect(unauthenticated.headers.get("www-authenticate")).toBe(
    'Bearer scope="read write", resource_metadata="https://mcp.agentkit.test/.well-known/oauth-protected-resource/mcp"');
  // A presented token that fails validation is told so (RFC 6750 section 3.1); no token gets no error code.
  const invalid = 'Bearer error="invalid_token", scope="read write", resource_metadata="https://mcp.agentkit.test/.well-known/oauth-protected-resource/mcp"';
  const revoked = await hosted(["read"], { authorize: async () => null }).post({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  expect(revoked.status).toBe(401);
  expect(revoked.headers.get("www-authenticate")).toBe(invalid);
  const expired = await hosted(["read"], { authorize: async () => ({ subject: "user", workspaceId: "workspace", expiresAt: Date.now() / 1000 - 1,
    scopes: ["read"], createClient: () => { throw new Error("unused"); } }) }).post({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  expect(expired.headers.get("www-authenticate")).toBe(invalid);
  const malformed = await handler.fetch(new Request(RESOURCE, { method: "POST", headers: { authorization: "Bearer not a token" } }));
  expect(malformed.status).toBe(401);
  expect(malformed.headers.get("www-authenticate")).toBe(invalid);
  const basic = await handler.fetch(new Request(RESOURCE, { method: "POST", headers: { authorization: "Basic dXNlcjpwYXNz" } }));
  expect(basic.headers.get("www-authenticate")).toBe(
    'Bearer scope="read write", resource_metadata="https://mcp.agentkit.test/.well-known/oauth-protected-resource/mcp"');
  const client = new Client({ name: "scope-test", version: "1" });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(RESOURCE), { requestInit: { headers: { authorization: "Bearer grant" } },
    fetch: async (input, init) => handler.fetch(new Request(input, init)) }));
  const tools = await client.listTools();
  expect(tools.tools).toHaveLength(16);
  expect(tools.tools.every(tool => JSON.stringify(tool._meta).includes('"read"'))).toBe(true);
});

it("answers a missing scope with a 403 insufficient_scope challenge before reaching the API", async () => {
  const withoutRead = hosted(["write"]);
  const refused = await withoutRead.post({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  expect(refused.status).toBe(403);
  expect(refused.headers.get("www-authenticate")).toContain('error="insufficient_scope", scope="read"');
  const readOnly = hosted(["read"]);
  const write = await readOnly.post({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "settings_instructions_update", arguments: { agentId: A, instructionsPrompt: "x" } } });
  expect(write.status).toBe(403);
  expect(await write.json()).toEqual({ error: "insufficient_scope", required: "write" });
  expect(write.headers.get("www-authenticate")).toBe(
    'Bearer error="insufficient_scope", scope="write", resource_metadata="https://mcp.agentkit.test/.well-known/oauth-protected-resource/mcp"');
  expect(readOnly.calls).toHaveLength(0);
  // The body the handler read to check the scope still reaches the MCP server intact.
  const read = await readOnly.post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "agents_get", arguments: { agentId: A } } },
    { "mcp-protocol-version": "2025-06-18" });
  expect(read.status).toBe(200);
  expect(await read.text()).toContain("Hosted");
  expect(readOnly.calls).toEqual([`https://agentkit.ai/api/v2/agents/${A}`]);
});

it("answers CORS preflight and accepts only the allowed origins", async () => {
  const { handler } = hosted(["read"], { allowedOrigins: ["https://inspector.test"] });
  const preflight = await handler.fetch(new Request(RESOURCE, { method: "OPTIONS",
    headers: { origin: "https://inspector.test", "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" } }));
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("access-control-allow-origin")).toBe("https://inspector.test");
  expect(preflight.headers.get("access-control-allow-methods")).toContain("POST");
  expect(preflight.headers.get("access-control-allow-headers")).toContain("authorization");
  const challenged = await handler.fetch(new Request(RESOURCE, { method: "POST", headers: { origin: "https://inspector.test" } }));
  expect(challenged.status).toBe(401);
  expect(challenged.headers.get("access-control-allow-origin")).toBe("https://inspector.test");
  expect(challenged.headers.get("access-control-expose-headers")).toContain("www-authenticate");
  for (const method of ["OPTIONS", "POST"]) {
    expect((await handler.fetch(new Request(RESOURCE, { method, headers: { origin: "https://attacker.test" } }))).status).toBe(403);
  }
  const any = hosted(["read"], { allowedOrigins: "*" });
  const anyOrigin = await any.post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { origin: "https://anywhere.test", "mcp-protocol-version": "2025-06-18" });
  expect(anyOrigin.status).toBe(200);
  expect(anyOrigin.headers.get("access-control-allow-origin")).toBe("*");
  // No Origin header: unchanged, and no CORS headers are added.
  expect((await any.post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { "mcp-protocol-version": "2025-06-18" })).headers.has("access-control-allow-origin")).toBe(false);
});

it("accepts an HTTP issuer only for a loopback resource and can leave metadata to the host", async () => {
  const authorize = async () => null;
  expect(() => createAgentkitHttpHandler({ resourceUrl: RESOURCE, authorizationServers: ["http://localhost:3000"], authorize })).toThrow(/HTTPS issuers/);
  expect(() => createAgentkitHttpHandler({ resourceUrl: "http://localhost:3000/api/mcp", authorizationServers: ["http://auth.agentkit.test"], authorize })).toThrow(/HTTPS issuers/);
  const local = createAgentkitHttpHandler({ resourceUrl: "http://localhost:3000/api/mcp", authorizationServers: ["http://localhost:3000"], authorize, serveMetadata: false });
  expect((await local.fetch(new Request("http://localhost:3000/.well-known/oauth-protected-resource/api/mcp"))).status).toBe(404);
  const challenged = await local.fetch(new Request("http://localhost:3000/api/mcp", { method: "POST" }));
  expect(challenged.headers.get("www-authenticate")).toContain('resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource/api/mcp"');
});

it("refuses JSON-RPC batches only after authentication and admission", async () => {
  const { handler, post, calls } = hosted(["read"]);
  // A stream that never closes: any attempt to read it before auth would hang.
  const unauthedReq = new Request(RESOURCE, {
    method: "POST", headers: { "content-type": "application/json" },
    body: new ReadableStream<Uint8Array>({ start() {} }),
    ...({ duplex: "half" } as object),
  });
  const unauthed = await handler.fetch(unauthedReq);
  expect(unauthed.status).toBe(401);
  expect(unauthed.headers.get("www-authenticate")).toContain('scope="read write"');
  expect(unauthedReq.bodyUsed).toBe(false);

  // Authenticated batch is refused with 400 JSON-RPC -32600 before dispatching tools.
  const batch = await post([
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agents_get", arguments: { agentId: A } } },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "agents_get", arguments: { agentId: A } } },
  ]);
  expect(batch.status).toBe(400);
  expect(await batch.json()).toEqual({
    jsonrpc: "2.0", id: null,
    error: { code: -32600, message: "JSON-RPC batches are not supported. Send one message per request." },
  });
  expect(calls).toHaveLength(0);
});

const expectedTools = {
  read: ["whoami", "agents_list", "agents_get", "sources_list", "sources_get", "conversations_list", "conversations_get",
    "contacts_list", "leads_list", "settings_ai_get", "settings_design_get", "settings_security_get",
    "settings_notifications_get", "settings_training_get", "training_status", "channels_list"],
  write: ["agents_create", "agents_update", "sources_add_text", "sources_add_qna", "sources_add_url", "sources_update",
    "settings_instructions_update", "settings_ai_update", "settings_design_update", "settings_security_update",
    "settings_notifications_update", "settings_training_update", "actions_toggle", "train_start", "chat"],
  delete: ["sources_delete"],
  export: ["conversations_export"],
};
const destructive = new Set(["sources_delete", "conversations_export", "settings_instructions_update", "settings_ai_update",
  "settings_security_update", "sources_update", "agents_update", "train_start", "actions_toggle"]);

async function toolClient(scopes: string[], agentIds?: string[]) {
  const requests: { path: string; method: string; body?: unknown }[] = [];
  const { handler } = hosted(scopes, { authorize: async () => ({
    subject: "subject", workspaceId: "workspace", expiresAt: Date.now() / 1000 + 3600, scopes, agentIds,
    createClient: signal => new AgentkitClient({ key: "test-key", signal, fetch: async (input, init) => {
      const url = new URL(String(input));
      requests.push({ path: url.pathname + url.search, method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return Response.json({ data: { id: B }, id: B, actionName: "Toggle me", enabled: true, updatedAt: "now", apiRequest: "private action configuration" });
    } }),
  }) });
  const client = new Client({ name: "tools-test", version: "1" });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(RESOURCE), { requestInit: { headers: { authorization: "Bearer grant" } },
    fetch: async (input, init) => handler.fetch(new Request(input, init)) }));
  return { client, requests };
}

it.each([["read"], ["read", "write"], ["read", "delete"], ["read", "export"], Object.keys(expectedTools)])(
  "advertises exactly the granted tools and their annotations for %j", async (...scopes) => {
    const { client } = await toolClient(scopes);
    const { tools } = await client.listTools();
    const visible = Object.entries(expectedTools).filter(([scope]) => scopes.includes(scope)).flatMap(([, names]) => names);
    expect(tools.map(t => t.name).sort()).toEqual(visible.sort());
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(expectedTools.read.includes(tool.name));
      expect(tool.annotations?.destructiveHint, tool.name).toBe(destructive.has(tool.name));
      if (tool.name === "train_start") expect(tool.description).toMatch(/re-crawls web sources and spends training credits/i);
      if (tool.name === "chat") expect(tool.description).toContain("spends message credits");
    }
  });

const timestamp = "2026-11-25T12:00:00Z";
type RouteCase = [tool: string, args: Record<string, unknown>, method: string, suffix: string, body?: unknown];
const routes: RouteCase[] = [
  ["sources_get", { documentId: B }, "GET", `/sources/${B}`],
  ["contacts_list", { cursor: "next" }, "GET", "/contacts?limit=10&cursor=next"],
  ["leads_list", { limit: 2, createdAfter: "2026-11-24" }, "GET", "/leads?limit=2&createdAfter=2026-11-24"],
  ["channels_list", {}, "GET", "/channels"],
  ["agents_update", { name: "Renamed" }, "PATCH", "", { name: "Renamed" }],
  ["sources_add_qna", { title: "FAQ", questions: ["Q"], answer: "A" }, "POST", "/sources/qna", { title: "FAQ", questions: ["Q"], answer: "A" }],
  ["sources_add_url", { url: "example.com" }, "POST", "/sources/url", { url: "example.com" }],
  ["sources_update", { documentId: B, answer: "A" }, "PATCH", `/sources/${B}`, { answer: "A" }],
  ["sources_update", { documentId: B, content: "Text" }, "PATCH", `/sources/${B}`, { content: "Text" }],
  ["sources_update", { documentId: B, title: "Rename" }, "PATCH", `/sources/${B}`, { title: "Rename" }],
  ["settings_ai_update", { instructionsPrompt: "p" }, "PATCH", "/settings/ai", { instructionsPrompt: "p" }],
  ["settings_design_update", { appearance: "Dark" }, "PATCH", "/settings/design", { appearance: "Dark" }],
  ["settings_security_update", { isPrivate: false }, "PATCH", "/settings/security", { isPrivate: false }],
  ["settings_notifications_update", { dailyEmails: false }, "PATCH", "/settings/notifications", { dailyEmails: false }],
  ["settings_training_update", { autoRetrainEnabled: true }, "PATCH", "/settings/training", { autoRetrainEnabled: true }],
  ["actions_toggle", { actionId: B, expectedUpdatedAt: timestamp, enabled: true }, "PATCH", `/actions/${B}/status`, { expectedUpdatedAt: timestamp, enabled: true }],
  ["train_start", {}, "POST", "/train"],
  ["chat", { message: "Hi" }, "POST", "/chat", { message: "Hi", channel: "playground", stream: false }],
  ["sources_delete", { documentId: B }, "DELETE", `/sources/${B}`],
  ["conversations_export", { cursor: "next", limit: 1, source: "widget" }, "GET", "/conversations/export?limit=1&cursor=next&source=widget"],
];

it("checks every expanded agent tool against the allowlist and dispatches the exact SDK request", async () => {
  const { client, requests } = await toolClient(Object.keys(expectedTools), [A]);
  const { tools } = await client.listTools();
  expect(tools.map(t => t.name)).not.toContain("agents_create");
  expect((await client.callTool({ name: "whoami", arguments: {} })).isError).not.toBe(true);
  expect(requests.pop()?.path).toBe("/api/v2/me");
  for (const [name, args, method, suffix, body] of routes) {
    const denied = await client.callTool({ name, arguments: { ...args, agentId: B } });
    expect(JSON.stringify(denied), name).toContain("AGENT_ACCESS_DENIED");
    expect(requests, name).toHaveLength(0);
    const result = await client.callTool({ name, arguments: { ...args, agentId: A } });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    if (name === "actions_toggle") expect(JSON.stringify(result)).not.toContain("private action configuration");
    expect(requests.pop(), name).toEqual({ path: `/api/v2/agents/${A}${suffix}`, method, body });
  }
});

it("rejects empty and mixed source patches before making an upstream request", async () => {
  const { client, requests } = await toolClient(["read", "write"]);
  for (const patch of [{}, { content: "x", answer: "x" }, { content: "x", questions: ["q"] }, { unknown: true }]) {
    expect((await client.callTool({ name: "sources_update", arguments: { agentId: A, documentId: B, ...patch } })).isError).toBe(true);
  }
  expect(requests).toHaveLength(0);
});

it.each([["sources_delete", "delete", "export"], ["conversations_export", "export", "delete"]])(
  "returns an insufficient_scope HTTP challenge for %s even with write and the other sensitive grant", async (name, required, other) => {
    const { post, calls } = hosted(["read", "write", other]);
    const response = await post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { agentId: A } } });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "insufficient_scope", required });
    expect(response.headers.get("www-authenticate")).toContain(`error="insufficient_scope", scope="${required}"`);
    expect(calls).toEqual([]);
  });

it.each([["--allow-writes", "write"], ["--allow-delete", "delete"], ["--allow-export", "export"]] as const)(
  "stdio %s grants only its matching access level", async (flag, scope) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentkit-grants-"));
    const client = new Client({ name: "stdio-scope", version: "1" });
    try {
      await client.connect(new StdioClientTransport({ command: process.execPath,
        args: ["dist/cli/index.js", "mcp", flag], env: { AGENTKIT_CONFIG_DIR: dir, AGENTKIT_API_KEY: "test-key" } }));
      const { tools } = await client.listTools();
      expect(tools.map(t => t.name).sort()).toEqual([...expectedTools.read, ...expectedTools[scope]].sort());
    } finally { await client.close(); await fs.rm(dir, { recursive: true, force: true }); }
  });

it("only requests the selected page of allowed agents and rejects invalid cursors", async () => {
  const { client, requests } = await toolClient(["read"], [B, A, B]);
  const list = (cursor?: string) => client.callTool({ name: "agents_list", arguments: { limit: 1, cursor } });
  const first = await list();
  expect(requests.map(r => r.path)).toEqual([`/api/v2/agents/${A}`]);
  const page = (first.structuredContent as { data: { pagination: { cursor: string } } }).data.pagination;
  expect(page).toEqual({ hasMore: true, cursor: expect.any(String) });
  const second = await list(page.cursor);
  expect(second.structuredContent).toMatchObject({ data: { pagination: { hasMore: false, cursor: null } } });
  expect((await list("bad")).isError).toBe(true);
  expect(requests.map(r => r.path)).toEqual([`/api/v2/agents/${A}`, `/api/v2/agents/${B}`]);
});
