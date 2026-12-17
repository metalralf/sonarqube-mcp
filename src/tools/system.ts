import { READ_ONLY, defineTool, settledValue } from './common.ts';

export const serverInfo = defineTool({
  name: 'sonar_server_info',
  title: 'Server and connection info',
  toolset: 'system',
  description:
    'Check the connection: whether SonarQube is reachable and UP, its version and edition, whether the token is valid, and how this MCP server is configured (default project, toolsets, read-only). Call this first when other tools fail.',
  annotations: READ_ONLY,
  input: {},
  async handler(_args, ctx) {
    const warnings: string[] = [];
    const [status, auth, nav] = await Promise.allSettled([
      ctx.client.get<{ status: string; version?: string }>('/api/system/status', {}, { auth: false }),
      ctx.client.get<{ valid: boolean }>('/api/authentication/validate'),
      ctx.client.get<{ edition?: string; version?: string }>('/api/navigation/global'),
    ]);
    const s = settledValue(status, 'status', warnings);
    const n = nav.status === 'fulfilled' ? nav.value : undefined;
    return {
      url: ctx.client.baseUrl,
      reachable: status.status === 'fulfilled',
      status: s?.status ?? null,
      version: s?.version ?? n?.version ?? null,
      edition: n?.edition ?? null,
      tokenValid: auth.status === 'fulfilled' ? auth.value.valid : (settledValue(auth, 'token', warnings), false),
      organization: ctx.config.organization ?? null,
      defaultProject: ctx.config.defaultProject ?? null,
      toolsets: [...ctx.config.toolsets],
      readOnly: ctx.config.readOnly,
      writesEnabled: ctx.config.enableWrites,
      ...(warnings.length ? { warnings } : {}),
    };
  },
});

export const systemTools = [serverInfo];
