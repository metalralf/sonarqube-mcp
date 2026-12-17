import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { connect, fakeSonar } from './helpers.ts';

const SNAPSHOT = new URL('./fixtures/tools-list.json', import.meta.url);
const ALL = { SONARQUBE_TOOLSETS: 'system,projects,issues,hotspots,rules,code,measures,analysis', SONARQUBE_ENABLE_WRITES: 'true' };

/** Rough token count (~4 characters per token), as clients serialize the tool list into the prompt. */
const tokens = (v: unknown) => Math.round(JSON.stringify(v).length / 4);

/**
 * What the snapshot locks down: everything an agent sees and relies on, but not the exact
 * JSON Schema rendering, which varies slightly between zod versions.
 */
function contract(tools: Awaited<ReturnType<typeof toolList>>) {
  const shape = (s: any, top = true): unknown =>
    s && typeof s === 'object'
      ? {
          type: s.type,
          ...(s.enum ? { enum: s.enum } : {}),
          ...(s.default !== undefined ? { default: s.default } : {}),
          // Item descriptions move around between zod versions; parameter descriptions are what agents read.
          ...(top && s.description ? { description: s.description } : {}),
          ...(s.items ? { items: shape(s.items, false) } : {}),
        }
      : s;
  return tools.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    annotations: t.annotations,
    required: t.inputSchema.required ?? [],
    params: Object.fromEntries(Object.entries(t.inputSchema.properties ?? {}).map(([k, v]) => [k, shape(v)])),
  }));
}

async function toolList(env: Record<string, string> = {}) {
  const s = await connect({ fetch: fakeSonar({}).fetch, env });
  const { tools } = await s.client.listTools();
  await s.close();
  return tools;
}

describe('published tool schemas', () => {
  it('match the committed snapshot (run with UPDATE_SNAPSHOTS=1 after an intended change)', async () => {
    const current = `${JSON.stringify(contract(await toolList(ALL)), null, 2)}\n`;
    if (process.env.UPDATE_SNAPSHOTS) writeFileSync(SNAPSHOT, current);
    assert.equal(current, readFileSync(SNAPSHOT, 'utf8'), 'tools/list changed: review the diff, then update the snapshot');
  });

  it('are byte-identical across server starts, so clients can cache the prompt', async () => {
    assert.equal(JSON.stringify(await toolList(ALL)), JSON.stringify(await toolList(ALL)));
  });

  it('stay within the token budget', async () => {
    const def = tokens(await toolList());
    const all = tokens(await toolList(ALL));
    assert.ok(def <= 4_500, `default tool list costs ~${def} tokens (budget 4,500)`);
    assert.ok(all <= 6_000, `full tool list costs ~${all} tokens (budget 6,000)`);
  });

  it('avoid JSON Schema features that stricter clients (e.g. Gemini, OpenAI strict mode) reject', async () => {
    const problems: string[] = [];
    const walk = (node: unknown, path: string) => {
      if (!node || typeof node !== 'object') return;
      const n = node as Record<string, unknown>;
      for (const k of ['anyOf', 'oneOf', 'allOf', 'propertyNames', 'patternProperties', '$ref']) if (k in n) problems.push(`${path}: uses ${k}`);
      if (Array.isArray(n.enum)) {
        if (n.type !== 'string' || n.enum.some((v) => typeof v !== 'string')) problems.push(`${path}: enum must be on a string type with string values`);
      }
      if (typeof n.additionalProperties === 'object') problems.push(`${path}: free-form object (additionalProperties schema)`);
      if (n.type === 'object' && path !== '' && !n.properties) problems.push(`${path}: object without properties`);
      for (const [k, v] of Object.entries(n)) {
        if (k === 'properties' && v && typeof v === 'object') for (const [p, s] of Object.entries(v)) walk(s, `${path}.${p}`);
        else if (k === 'items') walk(v, `${path}[]`);
      }
    };
    for (const t of await toolList(ALL)) walk(t.inputSchema, t.name);
    assert.deepEqual(problems, []);
  });
});
