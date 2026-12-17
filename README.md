# sonarqube-mcp

A [Model Context Protocol](https://modelcontextprotocol.io) server that gives AI agents access to SonarQube: quality gates, issues, security hotspots, rules, source with coverage, metrics, and (opt-in) local analysis.

Works with **SonarQube Server** (10.4+ / 2025.x LTA), **Community Build**, and **SonarQube Cloud**. Small Node.js process, no JVM, starts in well under a second.

> **v2 is a rewrite.** Tool names and environment variables changed from 1.x; see [Migrating from 1.x](#migrating-from-1x).

## Quick start

Create a **user token** in SonarQube (*My Account → Security*; a `squ_…` token can read hotspots, project/global analysis tokens cannot).

### Claude Code plugin (recommended)

The plugin sets up the server and adds skills that drive it: fixing a failing quality gate, triaging an issue backlog by rule, reviewing a pull request, and reviewing security hotspots. Inside Claude Code:

```text
/plugin install sonarqube-mcp --marketplace metalralf/sonarqube-mcp
```

(or from a shell: `claude plugin marketplace add metalralf/sonarqube-mcp && claude plugin install sonarqube-mcp@metalralf-sonarqube`)

Claude Code then asks for your SonarQube URL and token; the token is kept in Claude Code's credential store, not in a config file. Change the settings later with `/plugin configure sonarqube-mcp@metalralf-sonarqube`. The skills are `/sonarqube-mcp:fix-quality-gate`, `/sonarqube-mcp:triage-issues`, `/sonarqube-mcp:review-pull-request` and `/sonarqube-mcp:security-review`, and Claude also picks them up on its own when a request matches.

### One setup for all your projects

You don't need one server entry per project. Leave `SONARQUBE_PROJECT` unset and the server works out the project for whatever you're working on, in this order:

1. a `projectKey` argument in the tool call;
2. `SONARQUBE_PROJECT`, if set;
3. the workspace folders your client shares with the server (MCP roots), then `SONARQUBE_PROJECT_DIR` (default: the server's working directory), looking for `sonar.projectKey` in `sonar-project.properties` or `projectKey` in SonarLint's `.sonarlint/connectedMode.json`, from that folder up to the repository root.

So adding a project is one file in that project:

```properties
# sonar-project.properties
sonar.projectKey=my-shop
sonar.sources=src
```

`sonar_server_info` shows which project is in use and where it was found. With several workspace folders that name different projects, tools ask for `projectKey` instead of guessing. The Claude Code plugin passes Claude Code's project folder automatically. For a shared HTTP server, each client sends `X-Sonarqube-Project: <key>`. The CLI uses the folder you run it in.

### Claude Code (server only)

```bash
claude mcp add sonarqube \
  -e SONARQUBE_URL=http://localhost:9000 \
  -e SONARQUBE_TOKEN=squ_... \
  -e SONARQUBE_PROJECT=my_project \
  -- npx -y github:metalralf/sonarqube-mcp#dist
```

### Claude Desktop, Cursor, VS Code and other clients

```json
{
  "mcpServers": {
    "sonarqube": {
      "command": "npx",
      "args": ["-y", "github:metalralf/sonarqube-mcp#dist"],
      "env": {
        "SONARQUBE_URL": "http://localhost:9000",
        "SONARQUBE_TOKEN": "squ_...",
        "SONARQUBE_PROJECT": "my_project"
      }
    }
  }
}
```

`#dist` is a prebuilt copy of `main`, published automatically on every push. To pin a release use its dist tag, e.g. `github:metalralf/sonarqube-mcp#dist-v2.0.0-alpha.1`.

For **SonarQube Cloud** set `SONARQUBE_URL=https://sonarcloud.io` (or `https://sonarqube.us` for the US region) and `SONARQUBE_ORG=<your organization>`.

### opencode

```json
{
  "mcp": {
    "sonarqube": {
      "type": "local",
      "command": ["npx", "-y", "github:metalralf/sonarqube-mcp#dist"],
      "environment": { "SONARQUBE_URL": "http://localhost:9000", "SONARQUBE_TOKEN": "squ_...", "SONARQUBE_PROJECT": "my_project" }
    }
  }
}
```

Try it interactively with the MCP Inspector: `npm run build && npm run inspect`.

## Tools

14 read-only tools by default, grouped into toolsets; write tools are opt-in. Every tool declares MCP annotations (`readOnlyHint`, etc.), returns compact JSON as both text and `structuredContent`, and list tools page with an opaque `nextCursor`.

| Toolset | Tool | What it does |
|---|---|---|
| `system` | `sonar_server_info` | Reachability, version, edition, token validity, active config |
| `projects` | `sonar_list_projects` | Find project keys |
| | `sonar_project_health` | Quality gate + failing conditions, key metrics, open issues by quality/severity, hotspots to review, last analysis |
| | `sonar_list_branches` | Branches and pull requests with quality gate status |
| `issues` | `sonar_search_issues` | Filter by file, software quality, severity, status, rule, tag, new code; data-flow steps; optional summary counts |
| | `sonar_get_issue` | One issue in full: data flow (where tainted or null data comes from), comments, status history |
| | `sonar_change_issue_status` ✎ | Transition (accept, falsepositive, reopen…) and/or comment on up to 50 issues |
| `hotspots` | `sonar_search_hotspots` | Hotspots to review / reviewed |
| | `sonar_get_hotspot` | Location, rule, data flow, comments |
| | `sonar_review_hotspot` ✎ | Mark FIXED / SAFE / ACKNOWLEDGED or back to TO_REVIEW |
| `rules` | `sonar_get_rule` | Why it matters and how to fix, as plain text, with framework-specific variants |
| `code` | `sonar_get_source` | Source lines with coverage marks and git blame |
| | `sonar_get_duplications` | Duplicated blocks and where they are duplicated |
| `measures` | `sonar_get_measures` | Any metrics for a project or file |
| | `sonar_find_files` | Rank files by a metric, worst first (uncovered lines, coverage, complexity, duplication, issues…) |
| | `sonar_metrics_history` | Metric trend across analyses |
| `analysis` *(opt-in)* | `sonar_run_analysis` ✎ | Run SonarScanner on a local directory, wait for processing, return the quality gate. Long scans continue in the background and return a `jobId` before the client's request timeout |
| | `sonar_get_analysis_status` | Wait for or check a background analysis |

✎ = changes state. Issue and hotspot changes appear only with `SONARQUBE_ENABLE_WRITES=true`; `SONARQUBE_READ_ONLY=true` hides every ✎ tool. Tools that are switched off are not registered at all, so agents never try them.

The whole default tool list costs about 4.3k tokens of context; CI fails if it grows past budget, if the published schemas change unexpectedly, or if they use JSON Schema features that stricter clients (Gemini, OpenAI strict mode) reject. Array parameters also accept JSON-encoded strings and pull request IDs may be numbers, since some clients send them that way.

`sonar_project_health` also reports what changed since the previous analysis: metric deltas marked `better` or `worse`, and events such as a quality gate turning red. It comes from SonarQube's own history, so it works from the first call.

### Prompts

`fix-quality-gate`, `fix-file-issues`, `review-pull-request` and `security-review` give clients ready-made workflows built from these tools. (With the Claude Code plugin, the skills cover the same ground in more depth.)

### Resources

For clients that browse resources (resource pickers, or [mcpfs](https://github.com/openai/mcpfs) mounts):

- `sonarqube://rules/{ruleKey}`: a rule's explanation and fix guidance as Markdown
- `sonarqube://projects/{projectKey}/health`: the same report as `sonar_project_health`, as JSON; the default project's is listed

## Command line (CI)

The same package works as a command-line tool, with the same configuration variables:

```bash
npx -y github:metalralf/sonarqube-mcp#dist health                 # gate, metrics, changes since the previous analysis
npx -y github:metalralf/sonarqube-mcp#dist health --fail-on-gate  # exit 1 unless the gate passes
npx -y github:metalralf/sonarqube-mcp#dist issues --new-code --severity BLOCKER,HIGH --fail-on-issues
```

`--json` prints a versioned document (`schemaVersion: 1`) for scripts; the text output is for people and may change. `-p/--project`, `-b/--branch` and `--pull-request` pick the scope. Exit codes: 0 ok, 1 check failed, 2 usage or configuration error, 3 SonarQube error.

## Configuration

All configuration is through environment variables and is validated at startup; a bad value stops the server with a clear message.

| Variable | Default | |
|---|---|---|
| `SONARQUBE_URL` | `http://localhost:9000` | Server URL |
| `SONARQUBE_TOKEN` | — | User token. Without it requests are anonymous (public projects only) |
| `SONARQUBE_ORG` | — | SonarQube Cloud organization (`SONARQUBE_ORGANIZATION` also accepted) |
| `SONARQUBE_PROJECT` | — | Fixed project key. Leave unset to detect it per project (see "One setup for all your projects") |
| `SONARQUBE_PROJECT_DIR` | working directory | Folder to look in for the project's `sonar-project.properties` |
| `SONARQUBE_AUTH_SCHEME` | `bearer` | `bearer` (falls back to Basic automatically for SonarQube before 10.0) or `basic` |
| `SONARQUBE_TOOLSETS` | all but `analysis` | Comma-separated: `system,projects,issues,hotspots,rules,code,measures,analysis` |
| `SONARQUBE_ENABLE_WRITES` | `false` | Register tools that change SonarQube (issue transitions and comments, hotspot reviews) |
| `SONARQUBE_READ_ONLY` | `false` | Hide every tool that changes state, overriding the above |
| `SONARQUBE_TIMEOUT_MS` | `30000` | Per-request timeout (GETs are retried on 429/5xx) |
| `SONARQUBE_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` (logs go to stderr) |
| `NODE_EXTRA_CA_CERTS` | — | Path to a PEM bundle for a SonarQube behind a corporate or self-signed CA (standard Node.js variable) |

### Local analysis (opt-in)

Enable with `SONARQUBE_ENABLE_ANALYSIS=true` (or list `analysis` in `SONARQUBE_TOOLSETS`). Only available over stdio. `projectDir` defaults to the current project folder.

| Variable | Default | |
|---|---|---|
| `SONARQUBE_ANALYSIS_ROOTS` | `SONARQUBE_PROJECT_DIR` | Comma-separated directories the agent may analyze. Paths are resolved through symlinks |
| `SONARQUBE_SCANNER` | `auto` | `docker`, `local` (`sonar-scanner` on PATH) or `auto` (Docker if available) |
| `SONARQUBE_SCANNER_IMAGE` | `sonarsource/sonar-scanner-cli:11.1` | Pinned scanner image |
| `SONARQUBE_SCANNER_TIMEOUT_MS` | `600000` | Scanner timeout |

The scanner runs via `execFile` (no shell). The token reaches it through the environment, never the command line, and `sonar.token`/`sonar.host.url` cannot be overridden by the agent.

### Remote server (Streamable HTTP)

Run one server for a team, or behind your platform's gateway:

| Variable | Default | |
|---|---|---|
| `SONARQUBE_TRANSPORT` | `stdio` | `http` for MCP Streamable HTTP at `/mcp` |
| `SONARQUBE_HTTP_HOST` / `_PORT` | `127.0.0.1` / `8080` | Bind address |
| `SONARQUBE_MCP_AUTH_TOKEN` | — | **Required.** Clients send `Authorization: Bearer <token>` |
| `SONARQUBE_HTTP_ALLOWED_HOSTS` | loopback names when bound to loopback | Accepted `Host` headers (DNS-rebinding protection) |
| `SONARQUBE_HTTP_ALLOWED_ORIGINS` | see below | Accepted `Origin` headers; when set, only these (plus loopback) are accepted |
| `SONARQUBE_HTTP_ALLOW_NO_AUTH` | `false` | Skip auth; only allowed on a loopback bind |

Origin policy: loopback origins are always accepted. On a loopback bind with no allowlist, nothing else is. On a public bind with bearer auth and no allowlist, any origin is accepted, because a web page would still need the token and desktop clients (Electron apps, IDE webviews) send their own origins.

Clients can ask for fewer tools per request with `X-Sonarqube-Toolsets: issues,rules` and `X-Sonarqube-Read-Only: true`. These headers only narrow what the server offers; they can't widen it. `X-Sonarqube-Project: <key>` sets the default project for that client.

The HTTP server is stateless (no sessions), so it scales horizontally. `GET /healthz` is unauthenticated. Terminate TLS in front of it.

```bash
cp .env.example .env   # fill in SONARQUBE_URL, SONARQUBE_TOKEN, SONARQUBE_MCP_AUTH_TOKEN
docker compose up --build
claude mcp add --transport http sonarqube http://localhost:8080/mcp --header "Authorization: Bearer $SONARQUBE_MCP_AUTH_TOKEN"
```

Kubernetes: `helm install sonarqube-mcp ./charts/sonarqube-mcp --set sonarqubeUrl=https://sonar.example.com --set existingSecret=sonarqube-mcp` (the Secret holds `SONARQUBE_TOKEN` and `SONARQUBE_MCP_AUTH_TOKEN`).

## Migrating from 1.x

- The custom REST API (`POST /tools/:name`) is gone; HTTP mode now speaks real MCP at `/mcp` and requires a bearer token.
- 43 overlapping tools became 18 focused ones (14 read-only tools by default). Rough mapping: `sonar_summary`/`sonar_project_report`/`sonar_quality_gate`/`sonar_analysis_status` → `sonar_project_health`; `sonar_issues`/`sonar_new_issues*`/`sonar_issues_summary`/`sonar_file_issues` → `sonar_search_issues`; `sonar_set_issue_status`/`sonar_issues_bulk_transition` → `sonar_change_issue_status`; `sonar_coverage_files`/`sonar_worst_metrics`/`sonar_search_duplicated_files` → `sonar_find_files`; `sonar_source`/`sonar_scm_info`/`sonar_file_coverage_details` → `sonar_get_source`; `sonar_ping` → `sonar_server_info`. `sonar_raw` and `sonar_call_multiple` were removed.
- Issues use the Clean Code taxonomy: filter by `softwareQualities` and impact `severities` (`BLOCKER…INFO`); use the `accept` transition instead of `wontfix`.
- Renamed variables: `SONARQUBE_API_TIMEOUT` → `SONARQUBE_TIMEOUT_MS`, `SONARQUBE_DOCKER_IMAGE` → `SONARQUBE_SCANNER_IMAGE`, `SONARQUBE_DISABLE_DOCKER=true` → `SONARQUBE_SCANNER=local`. Removed: `SONARQUBE_DOCKER_FLAGS`, `SONARQUBE_DOCKER_MOUNT_PATH`, `SONARQUBE_SOURCE_CONTEXT`.
- Default auth scheme is now `bearer`, with an automatic fallback to Basic for SonarQube before 10.0.
- Tools that change SonarQube are opt-in: set `SONARQUBE_ENABLE_WRITES=true`.
- `sonar_run_analysis` takes `properties` as a list of `key=value` strings and may return a `jobId` for long scans.

## Releases

Pushing to `main` runs `.github/workflows/release.yml`, which publishes the prebuilt `dist` branch (what `npx …#dist` installs) and the container image `ghcr.io/metalralf/sonarqube-mcp` (`latest`, the package version, and `sha-<commit>`). Pushing a `vX.Y.Z` tag also creates the pinnable `dist-vX.Y.Z` tag.

## Development

Requires Node.js 22.18+ to develop (tests run TypeScript directly); the built package runs on Node 20+.

```bash
npm ci
npm run typecheck
npm test          # unit + protocol tests against a fake SonarQube
npm run test:coverage   # same, plus coverage/lcov.info for SonarQube
npm run build     # → dist/
```

CI also runs an end-to-end job against a real SonarQube Community Build (`test/e2e/run.ts`). See [AGENTS.md](AGENTS.md) for the code layout and conventions.

## License

Licensed under the **[Elastic License 2.0](https://www.elastic.co/licensing/elastic-license)** (ELv2); see `LICENSE` and `NOTICE`.

In plain terms (the license text is what counts):

- **Companies and individuals can use it for free**, including commercially and in production, and can modify it.
- You may redistribute it, modified or not, as long as the license and copyright notices stay intact.
- You may **not** offer it to third parties as a hosted or managed service that gives them access to a substantial part of its functionality.

Copyright stays with the author, and future versions may be released under different terms.

Third-party dependencies (such as `@modelcontextprotocol/sdk` and `zod`, both MIT) are not part of this repository and remain under their own licenses, including where the Docker image bundles them.
