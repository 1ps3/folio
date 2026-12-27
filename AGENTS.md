# Folio contributor guide

Read [the design contract](spec/DESIGN_CONTRACT.md) and [parity matrix](spec/PARITY_MATRIX.yaml) before UI or API work.
Find the rule being changed and exercise its check. Update shared expectations and fixtures with intentional changes.

- Keep Folio's palette, editorial hierarchy, reading actions, spoiler gates and wire names consistent.
- Keep Web interactions native to the browser. Never transplant Apple or Android chrome.
- Reuse the registered FolioSelect, FolioPageHeader and FolioSheetActions patterns where applicable.
  Use a portaled `<FolioSelect />` for Web choices. Raw `<select>` is banned.
- Preserve keyboard operation, focus return, visible focus and reduced motion.
- Use the bundled covers and deterministic demo fixtures for visual review.
- Run `node spec/tools/verify-spec.mjs`, `npm test` and `npm run typecheck`.
- Report missing or stale captures. Never silently approve or overwrite baselines.
  Require explicit human review before replacing an accepted image.
