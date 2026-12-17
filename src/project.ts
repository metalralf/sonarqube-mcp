import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/**
 * Finding the SonarQube project for the code being worked on, so one server configuration
 * serves every project (issue #20). The key lives in the project itself, where the scanner
 * and SonarLint already look for it.
 */

export interface DetectedProject {
  key: string;
  /** Where the key came from, e.g. "/home/me/app/sonar-project.properties". */
  source: string;
  organization?: string;
}

/** Minimal Java .properties reader: key=value or key: value, # and ! comments, trimmed. */
export function parseProperties(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const eq = line.indexOf('=');
    const colon = line.indexOf(':');
    const at = eq === -1 ? colon : colon === -1 ? eq : Math.min(eq, colon);
    if (at <= 0) continue;
    out.set(line.slice(0, at).trim(), line.slice(at + 1).trim());
  }
  return out;
}

function fromDir(dir: string): DetectedProject | undefined {
  const props = join(dir, 'sonar-project.properties');
  if (existsSync(props)) {
    const p = parseProperties(readFileSync(props, 'utf8'));
    const key = p.get('sonar.projectKey');
    if (key) return { key, source: props, ...(p.get('sonar.organization') ? { organization: p.get('sonar.organization')! } : {}) };
  }
  // SonarLint / SonarQube for IDE connected mode, shared in the repository.
  const connected = join(dir, '.sonarlint', 'connectedMode.json');
  if (existsSync(connected)) {
    try {
      const j = JSON.parse(readFileSync(connected, 'utf8')) as { projectKey?: unknown; sonarCloudOrganization?: unknown };
      if (typeof j.projectKey === 'string' && j.projectKey) {
        return {
          key: j.projectKey,
          source: connected,
          ...(typeof j.sonarCloudOrganization === 'string' ? { organization: j.sonarCloudOrganization } : {}),
        };
      }
    } catch {
      /* unreadable file: ignore */
    }
  }
  return undefined;
}

/**
 * Look in `dir` and its parents up to the repository root (a folder with .git), so starting
 * from a subfolder of a project still finds the project's settings.
 */
export function detectProject(dir: string, maxDepth = 6): DetectedProject | undefined {
  let current = resolve(dir);
  for (let i = 0; i < maxDepth; i++) {
    const found = fromDir(current);
    if (found) return found;
    if (existsSync(join(current, '.git'))) return undefined;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

export type Detection = { project: DetectedProject } | { ambiguous: DetectedProject[]; searched: string[] } | { none: true; searched: string[] };

/** Detect from several folders (e.g. MCP roots). Distinct keys in different folders are ambiguous. */
export function detectFromDirs(dirs: readonly string[]): Detection {
  const found = new Map<string, DetectedProject>();
  for (const d of dirs) {
    const p = detectProject(d);
    if (p && !found.has(p.key)) found.set(p.key, p);
  }
  const all = [...found.values()];
  if (all.length === 1) return { project: all[0]! };
  if (all.length > 1) return { ambiguous: all, searched: [...dirs] };
  return { none: true, searched: [...dirs] };
}
