---
name: triage-issues
description: Triage a backlog of SonarQube issues by rule, deciding per class what to fix, accept or mark as false positive. Use for large issue counts, cleanup sprints, or "work down our SonarQube findings".
---

# Triage SonarQube issues by rule

Large backlogs are mostly a few rules repeated many times. Decide per rule, then act per issue.

1. **Size it.** Call `sonar_search_issues` with `includeSummary: true` and `pageSize: 1` to get counts by rule, software quality and severity. Optionally narrow with `newCodeOnly`, `branch` or `files`.
2. **Take the top rules one at a time.** For each: `sonar_get_rule`, then `sonar_search_issues` with `rules: ["<rule>"]` to see examples (read 3 to 5 with `sonar_get_source`).
3. **Propose a decision per rule** to the user, in a short table: rule, count, decision, reason.
   - **Fix**: the rule points at real risk or real maintenance cost here.
   - **Accept**: valid finding, but a deliberate trade-off in this codebase (say what the trade-off is).
   - **False positive**: the rule misfires on this pattern (say why).
4. **Wait for the user's go-ahead** before changing any status.
5. **Act.**
   - Fix: change the code, rule by rule, keeping changes reviewable.
   - Accept / false positive: `sonar_change_issue_status` with `transition: "accept"` or `"falsepositive"` and a `comment` that states the reason. It takes up to 50 issue keys per call; page through with `nextCursor`. This needs SonarQube writes enabled in the plugin settings and the Administer Issues permission.
6. **Report** per rule what was fixed, accepted or marked, and what remains.

Never accept or mark issues in bulk without a stated reason; the comment is the audit trail.
