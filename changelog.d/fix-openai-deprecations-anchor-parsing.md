### Fixed
- Parse OpenAI deprecation table rows that begin with empty HTML `<a id="..."></a>` anchor tags and skip the non-model `Self-serve fine-tuning API and dashboard` past-deprecation row in `lib/model-policy-freshness-sources.ts`, keeping fail-closed rejection on non-empty or unexpected HTML tags.
