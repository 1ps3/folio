# Folio · Apple

Read `spec/DESIGN_CONTRACT.md` and `spec/PARITY_MATRIX.yaml` before UI or API work.
Check the macos and ios columns, including iPadOS and Duo layouts where applicable.

- Keep Folio colours, editorial rhythm, action availability, spoiler gates and wire fields aligned.
- Reuse FolioPageHeader, FolioSheetActions and FolioCornerMetrics.
  Use native Picker or Menu for the Web FolioSelect role.
- Keep system Liquid Glass, TabView and NavigationSplitView native. Never transplant CSS or Material chrome.
- Keep macOS sheet footers 36pt with ⌘↩ and Esc. Keep Sign in with Apple full-width.
- Exercise the shared reading and poll fixtures, bundled covers and affected matrix checks.
- Review matching screenshots at normal and large text sizes. Flag missing or stale captures.
- Never silently approve or overwrite baselines. Require explicit human review for replacements.
