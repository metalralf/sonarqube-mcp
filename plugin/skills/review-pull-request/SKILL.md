---
name: review-pull-request
description: Review a pull request using SonarQube's analysis of it, placing each finding on the changed lines with a concrete fix. Use when asked to review a PR or check a branch before merge.
---

# Review a pull request with SonarQube

SonarQube computes the findings; your job is to place them in the diff, judge them and propose fixes.

1. **Identify the pull request** as SonarQube knows it: `sonar_list_branches` lists analyzed pull requests with their quality gate. If the PR has not been analyzed, say so and review the diff without SonarQube data.
2. **Gate and summary.** `sonar_project_health` with `pullRequest`. Note failing conditions.
3. **Findings.** `sonar_search_issues` with `pullRequest` and `includeSummary: true`. For security issues and null dereferences, call `sonar_get_issue` for the data flow. Check `sonar_search_hotspots` with `pullRequest` too.
4. **Read the diff locally** (`git diff <base>...HEAD`) and attach each finding to its changed line. Read each distinct rule once with `sonar_get_rule`.
5. **Write the review:**
   - Blocking first: failing gate conditions, BLOCKER/HIGH issues, unreviewed hotspots.
   - Then the rest, grouped by file, each with the line, the problem in one sentence and a concrete fix (code if short).
   - Then findings that look like false positives, with the reason.
6. Keep it a review: do not change issue statuses or push code unless the user asks.
