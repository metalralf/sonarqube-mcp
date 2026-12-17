---
name: fix-quality-gate
description: Get a project's SonarQube quality gate to pass. Use when a quality gate fails, CI is blocked by SonarQube, or the user asks to fix SonarQube findings on new code.
---

# Fix a failing SonarQube quality gate

Work from SonarQube's data, never from guesses. Change code only for real problems.

1. **See why it fails.** Call `sonar_project_health` (pass `branch` or `pullRequest` if the user is on one). List the failing conditions and the `sinceLastAnalysis` changes marked `worse`.
2. **Find the cause of each condition:**
   - New issues or ratings: `sonar_search_issues` with `newCodeOnly: true` and `includeSummary: true`. Start with BLOCKER and HIGH.
   - Coverage: `sonar_find_files` with `metric: "uncovered_lines"`, then `sonar_get_source` with `coverage: true` for the worst files to see the exact uncovered lines.
   - Duplication: `sonar_find_files` with `metric: "duplicated_lines_density"`, then `sonar_get_duplications`.
   - Hotspots: use the `security-review` skill; a person must decide on each one.
3. **Before fixing an issue,** read its rule once with `sonar_get_rule`. For security and null-pointer issues, call `sonar_get_issue`: the flow shows where the data comes from, which is usually where the fix belongs.
4. **Fix in the local code,** one rule at a time, matching the project's style. Write tests for uncovered lines that carry real logic, not for getters.
5. **Verify.** If `sonar_run_analysis` is available, run it (poll `sonar_get_analysis_status` with the `jobId` if it is still running), then call `sonar_project_health` again. Otherwise, tell the user to push and let CI analyze.
6. **Report** which conditions should now pass, what you changed, and anything left that needs a person.

If an issue is a false positive, explain why and leave it. Change its status only if the user asks, and only with a comment that says why.
