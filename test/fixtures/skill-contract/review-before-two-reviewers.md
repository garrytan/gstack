---
name: review
preamble-tier: 2
version: 1.0.0
description: "Use when you review a diff before it lands: local changes, a branch or a PR. Use for: review my changes, look over my diff, review this pr. (gstack)"
allowed-tools:
  - Bash
  - Read
  - Edit
  - Write
  - Grep
  - Glob
  - Agent
  - AskUserQuestion
  - WebSearch
  - Bash(~/.claude/skills/gstack/bin/gstack-skill-load:*)
triggers:
  - review my changes
  - look over my diff
  - review this pr
  - code review
  - check my diff
  - pre-landing review
contract:
  version: 1
  items:
    - { id: specialists-dispatched, kind: selected_specialists_dispatched, marker: "Dispatching N specialists:", large_diff: { marker: "DIFF_LINES: N", over: 200, names: [cross-cutting] } }
    - { id: edge-case-audit, kind: agent_dispatch, match: defensive-security and chaos engineer, task_name: edge-case-audit, inline_default: true }
    - { id: outside-voice, kind: outside_voice, pass: edge-case }
    - { id: review-report, kind: report_labels, heading: Pre-Landing Review, labels: [Gate edits], precision_gate: true }
---
