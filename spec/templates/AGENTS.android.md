# Folio · Android

Read `spec/DESIGN_CONTRACT.md` and `spec/PARITY_MATRIX.yaml` before UI or API work.
Find the Android check for each affected surface.

- Keep Folio colours, editorial rhythm, action availability, spoiler gates and wire fields aligned.
- Reuse FolioPageHeader and FolioSheetActions patterns in Compose.
  Use an M3 dropdown for the Web FolioSelect role.
- Use Material 3 surfaceContainer tones, ripples, ModalBottomSheet, NavigationBar and NavigationRail.
  Never transplant Liquid Glass, Apple sheet chrome or CSS controls.
- Preserve 48dp targets and predictive back. Check foldable postures with Jetpack WindowManager.
- Exercise the shared reading and poll fixtures, bundled covers and affected matrix checks.
- Compare compact, expanded and folded captures. Flag missing or stale results.
- Never silently approve or overwrite baselines. Require explicit human review for replacements.
