# Changelog

## [0.1.0] - 2026-12-02

### Added

- SubQ provider for Pi, with API-key login through `/login subq` or `SUBQ_API_KEY`.
- `subq-savant-1.4` chat model on Pi's OpenAI Chat Completions transport, with text and image input, tool calls, and SubQ's `low`, `high` and `max` reasoning efforts as thinking levels.
- `subq-snap-1.2` decision model for `bool`, `choice` and `score` questions, callable from codemode `models.classify()` and from extensions through `ctx.modelRegistry.classify()`, with image input and retries for rate-limited and failed requests.
- Warning at interactive session start when Savant is selected without a SubQ API key.
