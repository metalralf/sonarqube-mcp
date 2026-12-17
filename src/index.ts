#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ConfigError, loadConfig } from './config.ts';
import { createLogger } from './logger.ts';
import { VERSION, createServer, enabledTools } from './server.ts';
import { startHttpServer } from './transports/http.ts';

async function main() {
  const arg = process.argv[2];
  if (arg === '--version' || arg === '-v') {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (arg === '--help' || arg === '-h') {
    process.stdout.write(
      `sonarqube-mcp ${VERSION}\nMCP server for SonarQube. Configure with environment variables; see https://github.com/metalralf/sonarqube-mcp#configuration\n`,
    );
    return;
  }

  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  if (!config.token) logger.warn('SONARQUBE_TOKEN is not set: only public data will be readable.');
  logger.info(
    `v${VERSION} → ${config.url} | project=${config.defaultProject ?? '(none)'} | ${enabledTools(config).length} tools | writes=${config.readOnly ? 'off (read-only)' : config.enableWrites ? 'on' : 'off'}`,
  );

  if (config.transport === 'http') {
    const http = await startHttpServer(config, logger);
    const stop = () => void http.close().then(() => process.exit(0));
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    return;
  }

  const server = createServer(config, { logger });
  await server.connect(new StdioServerTransport());
}

main().catch((err: unknown) => {
  process.stderr.write(`[sonarqube-mcp] ${err instanceof ConfigError ? err.message : err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
