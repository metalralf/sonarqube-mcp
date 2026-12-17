---
name: security-review
description: Review SonarQube security hotspots and vulnerabilities with the user, deciding safe, fix or acknowledged for each. Use for security reviews, hotspots to review, or before a release.
---

# Review security hotspots and vulnerabilities

Hotspots are security-sensitive code that a person must judge. Prepare the judgment; let the user decide.

1. **List them.** `sonar_search_hotspots` (status `TO_REVIEW`), and `sonar_search_issues` with `softwareQualities: ["SECURITY"]` for confirmed vulnerabilities.
2. **For each hotspot:** `sonar_get_hotspot`, then `sonar_get_rule` for the risk and fix guidance, then `sonar_get_source` around the line (and the data-flow locations).
3. **Assess** in a short table: hotspot, file:line, category, your verdict with reasoning:
   - **SAFE**: the risky pattern is not exploitable here (say why: input is constant, validated, not user-controlled...).
   - **FIX**: exploitable or fragile; propose the code change.
   - **ACKNOWLEDGED**: real risk the team accepts for now (say what mitigates it).
4. **Vulnerabilities:** use `sonar_get_issue` for the data flow from source to sink and fix at the right point, usually where the untrusted input enters or just before the sink.
5. **Only after the user confirms,** record decisions with `sonar_review_hotspot` (status `REVIEWED`, resolution `SAFE`/`FIXED`/`ACKNOWLEDGED`, with a comment). This needs SonarQube writes enabled and the Administer Security Hotspots permission.

Hotspot tools need a user token (`squ_...`); a 403 means an analysis token is configured.
