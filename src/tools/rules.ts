import * as z from 'zod';
import { READ_ONLY, defineTool, htmlToText } from './common.ts';

interface RuleShow {
  rule: {
    key: string;
    name: string;
    lang?: string;
    langName?: string;
    type?: string;
    severity?: string;
    impacts?: { softwareQuality: string; severity: string }[];
    cleanCodeAttribute?: string;
    tags?: string[];
    sysTags?: string[];
    htmlDesc?: string;
    mdDesc?: string;
    descriptionSections?: { key: string; content: string; context?: { key: string; displayName: string } }[];
  };
}

const SECTION_TITLES: Record<string, string> = {
  introduction: 'Introduction',
  root_cause: 'Why is this an issue?',
  assess_the_problem: 'Assess the risk',
  how_to_fix: 'How to fix it',
  resources: 'Resources',
};
const SECTION_ORDER = Object.keys(SECTION_TITLES);

export const getRule = defineTool({
  name: 'sonar_get_rule',
  title: 'Explain a rule',
  toolset: 'rules',
  description:
    'Explain a SonarQube rule: why it matters and how to fix it, as plain text. Pass the rule key from an issue or hotspot (e.g. "typescript:S1854"). Some rules have framework-specific fix guidance; pass context to pick one.',
  annotations: READ_ONLY,
  input: {
    ruleKey: z.string().min(3).describe('Rule key, e.g. "java:S2259".'),
    context: z.string().optional().describe('Framework context key for "how to fix" (e.g. "spring"); listed in the response when available.'),
  },
  async handler({ ruleKey, context }, ctx) {
    const { rule } = await ctx.client.get<RuleShow>('/api/rules/show', { key: ruleKey, organization: ctx.client.organization });
    const sections = rule.descriptionSections ?? [];
    const contexts = [...new Map(sections.filter((s) => s.context).map((s) => [s.context!.key, s.context!.displayName])).entries()];
    const chosen = context ?? contexts[0]?.[0];

    let description: string;
    if (sections.length) {
      description = sections
        .filter((s) => !s.context || s.context.key === chosen)
        .sort((a, b) => SECTION_ORDER.indexOf(a.key) - SECTION_ORDER.indexOf(b.key))
        .map((s) => `## ${SECTION_TITLES[s.key] ?? s.key}${s.context ? ` (${s.context.displayName})` : ''}\n\n${htmlToText(s.content)}`)
        .join('\n\n');
    } else {
      description = htmlToText(rule.htmlDesc) || rule.mdDesc || '';
    }

    return {
      key: rule.key,
      name: rule.name,
      language: rule.langName ?? rule.lang,
      impacts: rule.impacts?.map((x) => `${x.softwareQuality}:${x.severity}`),
      ...(rule.impacts?.length ? {} : { type: rule.type, severity: rule.severity }),
      cleanCodeAttribute: rule.cleanCodeAttribute,
      tags: [...(rule.tags ?? []), ...(rule.sysTags ?? [])],
      ...(contexts.length ? { contexts: contexts.map(([key, name]) => ({ key, name })), context: chosen } : {}),
      description,
    };
  },
});

export const ruleTools = [getRule];
