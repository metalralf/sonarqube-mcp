# Release Process

## Version numbering

| Bump | When | Example |
|------|------|---------|
| **patch** | Bugfixes, scanner updates, docs, tests — no new tools | `1.5.0` → `1.5.1` |
| **minor** | New tools, features, refactors — all changes since last minor | `1.5.0` → `1.6.0` |
| **major** | Breaking changes (tool removal, env var renames, SDK bump) | `1.5.0` → `2.0.0` |

## When to cut a release

- **3+ new tools** since last release → minor
- **Critical bugfix** → patch (cut immediately, don't wait)
- **Enough time passed** with accrued fixes → patch
- **Main feels stable enough** → any version you feel comfortable tagging

## Release checklist

1. **Create `release/vX.Y.Z` branch** from main

2. **Run gate**
   ```
   npm run typecheck
   npm test
   npm run build
   ```

3. **Update CHANGELOG.md**
   - Summarize all changes since the last release tag
   - Group by: Added, Changed, Fixed
   - Reference commit hashes or PR numbers

4. **Bump version** in these files:
   - `package.json` and `package-lock.json` — `version` field (the server reads its version from package.json)
   - `charts/sonarqube-mcp/Chart.yaml` — `version` and `appVersion`
   - `plugin/.claude-plugin/plugin.json` — `version` (Claude Code only updates the plugin when it changes)
   - `README.md` — pinned `#vX.Y.Z` in install snippets

5. **Commit** as `chore: bump to vX.Y.Z`

6. **Tag and push**
   ```
   git tag vX.Y.Z
   git push origin vX.Y.Z
   git push origin release/vX.Y.Z
   ```

7. **Check the Release workflow**: it publishes `dist-vX.Y.Z` (pinnable npx install) and the `ghcr.io` image tags.

8. **Create GitHub Release** using the tag
   - Title: `vX.Y.Z`
   - Description: paste CHANGELOG entry

9. **Merge `release/vX.Y.Z` back to main** if any fixes were made on the release branch

## Post-release

- Start the next iteration on main
