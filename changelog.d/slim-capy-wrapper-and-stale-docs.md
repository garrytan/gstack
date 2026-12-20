### Changed
- Slim `capy/skill/gstack/SKILL.md` from 26,548 B to 15,539 B (-41.5%) by removing hardcoded model IDs, internal ticket references, and duplicated approval/brief prose already owned by `capy/skill/gstack/captain.md`, `bin/gstack-skill-start`, and `docs/model-policy.md`.
- Align `capy/skill/gstack/scripts/install.sh` to default `GSTACK_UPDATE_CHANNEL` to published `stable` (falling back to `main` when `stable` is absent or below the supported minimum from `origin`'s default branch; pass `GSTACK_UPDATE_CHANNEL=main` to follow every merge).

### Fixed
- Remove retired crew-share routing and stale external-intake wording from `captain/SKILL.md.tmpl` (regenerating `captain/SKILL.md` and `docs/context-bill.md`), `crew/docs/captain.md`, `docs/unattended.md`, and `crew/docs/troubleshooting.md`, and narrow the `capy-asks` runtime assertion in `test/budget-prompting-guidance.test.ts` to the emitted `capy-asks` block.
