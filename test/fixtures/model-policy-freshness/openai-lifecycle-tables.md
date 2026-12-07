# Deprecations

## Overview

Each model has one of three lifecycle states: Active, Deprecated, Shutdown.

## Upcoming deprecations

| Shutdown date | Affected model | Status | Recommended replacement | Notice date |
| --- | --- | --- | --- | --- |
| **Dec 11, 2026** | `gpt-5`, `gpt-5-2025-08-07` | Deprecated | `gpt-6.2-sol` | Jun 11, 2026 |
| **Jan 14, 2027** | GPT-4o (`gpt-4o-2024-08-06`, `gpt-4o-2024-11-20`) | Deprecated | `gpt-6-luna` | Oct 14, 2026 |
| **Apr 1, 2027** | `gpt-5.3-codex` | Deprecated | `gpt-6.2-sol` | Oct 1, 2026 |

## Feature and endpoint deprecations

| Shutdown date | Affected feature or endpoint | Status | Recommended replacement | Notice date |
| --- | --- | --- | --- | --- |
| **Dec 15, 2026** | Self-serve fine-tuning job creation | Restricted access | See timeline. | May 7, 2026 |
| **Jan 11, 2027** | GPT-5.2, GPT-5.4 with EU data residency and `service_tier: fast` or `priority` | Deprecated | Standard processing | Nov 18, 2026 |
| **Feb 26, 2027** | `/v1/audio/translations` | Deprecated | `/v1/realtime/translations` | Aug 26, 2026 |

## Update to OpenAI’s self-serve fine-tuning

| Date | Update |
| --- | --- |
| Dec 15, 2026 | No new self-serve fine-tuning jobs. |

## Past deprecations

| Shutdown date | Affected model or feature | Listed replacement | Notice date |
| --- | --- | --- | --- |
| **Dec 1, 2026** | `gpt-image-1-mini` | `gpt-image-2.6-sunburst` | Jun 2, 2026 |
| **Nov 30, 2026** | `/v1/prompts` and reusable prompt objects | Move prompts into code | Jun 3, 2026 |
| **Nov 30, 2026** | Evals API and dashboard, Datasets, prompt optimizer, and graders for eval workflows | Promptfoo | Jun 3, 2026 |
| **Nov 30, 2026** | Agent Builder | Agents SDK | Jun 3, 2026 |
| **Sep 24, 2026** | Videos API | No one-to-one replacement | Mar 24, 2026 |
| **Aug 26, 2026** | Assistants API | Responses API | Aug 26, 2025 |
| **May 12, 2026** | OpenAI-Beta: realtime=v1 | Realtime API | Sep 15, 2025 |
| **Oct 28, 2024** | New fine-tuning training on `babbage-002` | `gpt-4o-mini` | Aug 29, 2024 |
| **Jun 13, 2024** Earliest estimate | `gpt-4-0314` Historical price $30.00 / 1M input tokens | `gpt-4o` | Jun 13, 2023 |
| **Jan 4, 2024** | Fine-tuning on `ada` Training price $0.40 / 1M tokens | `babbage-002` | Jul 6, 2023 |
