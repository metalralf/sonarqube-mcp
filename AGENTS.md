# AGENTS.md

Guidance for coding agents working on this repository.

## What this is

An MCP server for SonarQube, written in TypeScript on `@modelcontextprotocol/sdk` 1.x and `zod` 4. It talks to the SonarQube Web API and exposes a small set of focused tools, a few prompts, and two transports (stdio, stateless Streamable HTTP).

## Layout

```
src/
  index.ts             Entry: CLI subcommands (health, issues) or the MCP server (stdio or HTTP)
  cli.ts               Command-line use of the tools for CI; versioned --json output
  config.ts            Env parsing/validation (zod). All config lives here
  server.ts            createServer()/startServer(): tools, prompts, resources, error mapping
  normalize.ts         Repairs loosely-typed tool arguments on incoming messages
  project.ts           Detects the project key from sonar-project.properties / SonarLint connected mode
  text.ts              Linear-time string helpers (no backtracking regexes)
  logger.ts            stderr logger (stdout is reserved for JSON-RPC)
  sonar/client.ts      SonarClient: auth, timeouts, GET retries, SonarApiError + hints
  tools/common.ts      defineTool(), shared input fields, cursors, HTML→text helpers
  tools/<toolset>.ts   One file per toolset
  analysis/scanner.ts  Safe process execution, path-root checks, scanner properties
  transports/http.ts   Streamable HTTP: bearer auth, Host/Origin checks, per-request server
plugin/                Claude Code plugin: .claude-plugin/plugin.json (userConfig + MCP server) and skills/
.claude-plugin/        marketplace.json listing ./plugin
test/
  helpers.ts           fakeSonar() (fake Web API) + connect() (in-memory MCP client)
  *.test.ts            node:test suites, run through the real MCP protocol
  e2e/run.ts           Real-SonarQube check used by CI
```

## Commands

```bash
npm run typecheck && npm test && npm run build
```

Tests use Node's built-in TypeScript type stripping, so code must be erasable syntax only (no enums, namespaces or constructor parameter properties; `tsconfig` enforces `erasableSyntaxOnly`). Relative imports use `.ts` extensions; `tsc` rewrites them to `.js` on build.

## Adding or changing a tool

1. Put it in the right `src/tools/<toolset>.ts` using `defineTool({ name, title, description, toolset, annotations, input, handler })`. Set `write: true` if it changes state.
2. Write the description for the model: say when to use it and what it returns, and point to the next tool in the workflow.
3. Return compact, flat JSON: file paths rather than component keys, only fields an agent needs, `nextCursor` for lists (`decodeCursor`/`pageInfo`).
4. Throw `UserError` for bad input; let `SonarApiError` propagate (the server adds the hint).
5. Test it through `connect()` + `fakeSonar()`, asserting both the API parameters sent and the result. Cover behaviour, not lines.
6. If it hits a new endpoint, add it to `test/e2e/run.ts`.
7. Review the `tools/list` change and refresh the snapshot: `UPDATE_SNAPSHOTS=1 npm test`. The schema test also enforces a token budget and bans JSON Schema features stricter clients reject (anyOf/oneOf, free-form objects, non-string enums). Use `list()` for array parameters.
8. Long-running work must not block a call past ~55 s: return a handle and let the agent poll (see `sonar_run_analysis`), and report progress through `extra.progress`.

Prefer extending an existing tool with a parameter over adding a near-duplicate tool. Fewer, clearer tools work better for agents.

## SonarQube API notes

- Target SonarQube 10.4+ / 2025.x and SonarQube Cloud: use `impactSoftwareQualities`, `impactSeverities`, `issueStatuses`, and the `accept` transition. `severities`/`types`/`statuses` are legacy.
- `componentKeys` on `api/issues/search` is a deprecated alias of `components` that both Server and Cloud still accept.
- `api/issues/bulk_change` only applies `comment` when type/severity also changes, so comments go through `api/issues/add_comment`.
- Elasticsearch-backed searches cannot page past 10 000 results; `pageInfo` stops the cursor there.
- Hotspot endpoints need a user token; analysis tokens get 403.
- Pass `organization` where the endpoint needs it on SonarQube Cloud (`SonarClient.organization`).

## Security rules

- Never build shell command strings. Use `ExecFn` (execFile with an argument array).
- Secrets go through environment variables, never argv or logs.
- Analysis paths must pass `resolveProjectDir` (inside `SONARQUBE_ANALYSIS_ROOTS`, symlinks resolved).
- The HTTP transport must keep bearer auth plus Host/Origin validation; the analysis toolset stays unavailable over HTTP.

## Plugin and skills

- Skills in `plugin/skills/*/SKILL.md` describe workflows over the tools; keep tool names and parameters in them in sync when a tool changes.
- Validate with `claude plugin validate --strict .` and `claude plugin validate --strict ./plugin` (CI runs both).
- Bump `version` in `plugin/.claude-plugin/plugin.json` with each release, or users keep the old plugin copy.

## Don'ts

- Don't commit `.env`, tokens, or `sonar-project.properties` with credentials.
- Don't write to stdout outside the MCP transport.
- Don't tag releases; the maintainer does (see RELEASE.md).
