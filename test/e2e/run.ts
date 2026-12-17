/**
 * End-to-end check against a real SonarQube. Used by CI; run locally with:
 *   SONARQUBE_URL=http://localhost:9000 SONARQUBE_TOKEN=squ_... SONARQUBE_PROJECT=<analyzed project> \
 *     node --experimental-strip-types test/e2e/run.ts
 * Starts the built server (dist/index.js) over stdio and calls every read-only tool.
 */
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

const env = { ...process.env, SONARQUBE_READ_ONLY: 'true' } as Record<string, string>;
const transport = new StdioClientTransport({ command: process.execPath, args: ['dist/index.js'], env, stderr: 'inherit' });
const client = new Client({ name: 'e2e', version: '0' });
await client.connect(transport);

let failures = 0;
async function call(name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const text = (res.content[0] as { text: string }).text;
  if (res.isError) {
    failures++;
    console.error(`✖ ${name} ${JSON.stringify(args)}\n  ${text}`);
    return undefined;
  }
  console.log(`✔ ${name} ${JSON.stringify(args)} → ${text.slice(0, 160)}${text.length > 160 ? '…' : ''}`);
  return res.structuredContent as any;
}

const tools = (await client.listTools()).tools.map((t) => t.name);
assert.ok(!tools.includes('sonar_change_issue_status'), 'read-only mode hides write tools');

const info = await call('sonar_server_info');
assert.equal(info?.status, 'UP');
assert.equal(info?.tokenValid, true);

await call('sonar_list_projects');
const health = await call('sonar_project_health');
assert.ok(health?.qualityGate, 'quality gate present');
assert.equal(health?.warnings, undefined, `no partial failures: ${JSON.stringify(health?.warnings)}`);
assert.ok('sinceLastAnalysis' in (health ?? {}), 'health reports changes since the previous analysis');
await call('sonar_list_branches');
const resources = await client.listResources();
assert.ok(resources.resources.some((r) => r.uri.endsWith('/health')), 'default project health resource is listed');

const issues = await call('sonar_search_issues', { includeSummary: true, pageSize: 5 });
await call('sonar_search_issues', { severities: ['HIGH', 'MEDIUM'], softwareQualities: ['MAINTAINABILITY'], newCodeOnly: true });
const first = issues?.issues?.[0];
if (first) {
  await call('sonar_get_rule', { ruleKey: first.rule });
  await call('sonar_get_issue', { issueKey: first.key });
  const rule = await client.readResource({ uri: `sonarqube://rules/${first.rule}` });
  assert.match((rule.contents[0] as { text: string }).text, /^# /, 'rule resource renders markdown');
  console.log(`✔ resource sonarqube://rules/${first.rule}`);
  await call('sonar_search_issues', { files: [first.file] });
  await call('sonar_get_source', { file: first.file, from: Math.max(1, (first.line ?? 1) - 3), to: (first.line ?? 1) + 3, coverage: true, blame: true });
  await call('sonar_get_duplications', { file: first.file });
  await call('sonar_get_measures', { file: first.file });
} else {
  console.warn('! no issues found; skipped issue-dependent checks');
}

const hotspots = await call('sonar_search_hotspots');
if (hotspots?.hotspots?.[0]) await call('sonar_get_hotspot', { hotspotKey: hotspots.hotspots[0].key });

await call('sonar_get_measures');
for (const metric of ['uncovered_lines', 'coverage', 'cognitive_complexity', 'duplicated_lines_density']) await call('sonar_find_files', { metric, pageSize: 3 });
await call('sonar_metrics_history', { days: 2 });

// Print every open issue in this repository's own code, so CI logs show what to fix.
const own = (await client.callTool({ name: 'sonar_search_issues', arguments: { pageSize: 100 } })) as CallToolResult;
if (!own.isError) {
  const list = (own.structuredContent as { issues: { rule: string; file: string; line?: number; message: string; impacts?: string[] }[] }).issues;
  console.log(`\nOpen issues in this repository (${list.length}):`);
  for (const i of list) console.log(`  ${i.file}:${i.line ?? '-'} ${i.rule} [${(i.impacts ?? []).join(',')}] ${i.message}`);
}

await client.close();
if (failures) {
  console.error(`\n${failures} tool call(s) failed`);
  process.exit(1);
}
console.log('\nAll e2e tool calls succeeded.');
