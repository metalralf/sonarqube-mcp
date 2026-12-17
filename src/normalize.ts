import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type * as z from 'zod';
import type { ToolDefinition } from './tools/common.ts';

type Kind = 'array' | 'string' | 'other';

/** The base type of a field, looking through optional/default wrappers. */
function kindOf(schema: z.ZodType): Kind {
  let def = (schema as unknown as { _zod: { def: { type: string; innerType?: z.ZodType } } })._zod.def;
  while ((def.type === 'optional' || def.type === 'default' || def.type === 'nullable') && def.innerType) {
    def = (def.innerType as unknown as { _zod: { def: { type: string; innerType?: z.ZodType } } })._zod.def;
  }
  return def.type === 'array' ? 'array' : def.type === 'string' ? 'string' : 'other';
}

/**
 * Repair arguments some clients send in the wrong shape, before the SDK validates them:
 * arrays sent as JSON-encoded strings ('["a","b"]'), and numbers where a string is expected
 * (pull request IDs). Doing this on the message keeps the published JSON Schemas plain.
 */
export function normalizeArguments(tool: ToolDefinition<any>, args: Record<string, unknown>): Record<string, unknown> {
  let out: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(args)) {
    const field = tool.input[key] as z.ZodType | undefined;
    if (!field) continue;
    const kind = kindOf(field);
    let fixed = value;
    if (kind === 'array' && typeof value === 'string' && value.trim().startsWith('[')) {
      try {
        fixed = JSON.parse(value) as unknown;
      } catch {
        /* leave it for validation to report */
      }
    } else if (kind === 'string' && typeof value === 'number' && Number.isFinite(value)) {
      fixed = String(value);
    }
    if (fixed !== value) (out ??= { ...args })[key] = fixed;
  }
  return out ?? args;
}

/** Connect a server and repair tools/call arguments on their way in. */
export async function connectServer(server: McpServer, transport: Transport, tools: readonly ToolDefinition<any>[]): Promise<void> {
  await server.connect(transport);
  const byName = new Map(tools.map((t) => [t.name, t]));
  const deliver = transport.onmessage;
  transport.onmessage = (message, extra) => {
    const m = message as { method?: string; params?: { name?: string; arguments?: unknown } };
    if (m.method === 'tools/call' && m.params && typeof m.params.name === 'string' && m.params.arguments && typeof m.params.arguments === 'object') {
      const tool = byName.get(m.params.name);
      if (tool) {
        const args = normalizeArguments(tool, m.params.arguments as Record<string, unknown>);
        if (args !== m.params.arguments) message = { ...message, params: { ...m.params, arguments: args } } as typeof message;
      }
    }
    deliver?.(message, extra);
  };
}
