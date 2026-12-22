### Added
- **Design mockups can run on Gemini through Vertex AI, with no API key.** `$D setup --vertex-project <project-id>` uses your `gcloud` login and bills your Google Cloud project, for organizations that block API keys or keep AI spend on their Cloud bill. Only the project ID is saved; each run asks `gcloud` for a short-lived token. Contributed by @mikhailsal.
