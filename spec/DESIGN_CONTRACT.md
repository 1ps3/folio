# Folio · Same Brand, Native Soul

Use this contract when building or reviewing a Folio surface.
A reader should recognise the same library, know what happens next and still feel at home on their OS.

Start with the matching rule in [PARITY_MATRIX.yaml](PARITY_MATRIX.yaml).
Each rule has a repeatable check and one expectation per platform. A null Hub cell means no server behaviour.
The matrix uses JSON-compatible YAML 1.2 so every client can load it with a JSON decoder.
These are target behaviours. A registry entry alone never certifies a build.

## Shared Brand DNA

### Colour and hierarchy

| Role | Reference | Use |
| --- | --- | --- |
| Rosewood | `#e2729b` / deep `#a8385f` | Active state, eyebrow, editorial accent |
| Espresso | `#171614` / raised `#1e1d1b` | Library background and surfaces |
| Parchment | `#f4f1ea` / paper `#f3efe8` | Primary ink on dark, paper details |

Keep these roles across themes. Adjust contrast for system settings and pair colour cues with text or shape.
Use a short, tracked, uppercase rosewood mono eyebrow above a confident sans title.
Give one meaningful word the rosewood serif italic accent, as in “Your *shelves.*”
Use sans for actions and body copy. Reserve mono for labels, counts and catalogue details.

### Page rhythm

Use the registered `FolioPageHeader` pattern for sibling pages.
Align the eyebrow, title, divider and first control row to the same leading inset.
The Web uses these CSS pixel values at normal text size.

| Compact inset | Wide inset | Eyebrow → title | Title → rule | Rule → controls |
| --- | --- | --- | --- | --- |
| 16 | 36 at 768, 40 at 1024 | 6 | 16 | 18 |

Keep the order and relative gaps on native screens. Account for safe areas and native bars once.
At large text sizes let controls wrap below the title. Keep the primary action reachable.
Switch between Shelves and Dig Next at fixed width to spot a jumping baseline.

### Reading actions

Apply the first matching rule everywhere, including pills, cards and detail screens.

| Condition | Label | Destination |
| --- | --- | --- |
| No readable copy, at any progress | Find | Search for a copy of this book |
| Readable, progress above zero, status other than finished | Continue | Resume at saved position |
| All remaining readable copies, including finished | Read | Open for a fresh read |

File availability wins over progress. A catalogue record or cover alone cannot open a reader.
Run [reading-states.json](fixtures/reading-states.json) through the platform's action resolver.
Compare its lowercase action ID with `expected`. Progress uses integer percentages from 0 to 100.

### Books and covers

Bundle all 12 original JPEGs in [covers.manifest.json](assets/covers.manifest.json).
Resolve `cover_id` by manifest ID. Paths are repo-relative and the Web serves each at `/covers/<filename>`.
Keep the original bytes, proportions and artwork. Verify the bundle before comparing screenshots.
Use [demo-library.json](fixtures/demo-library.json) in its listed order. Keep Dracula at 82%.
Show the binding, spine, page block, directional highlights and a grounded shadow in 3D views.
Keep covers legible at shelf scale. Reduced motion retains depth without tilt or animated turns.

### Folio Archival Gallery & Shelf Studio

Let the library wall run full bleed, with unboxed architectural ledges and one page scroll.
Keep the header and controls on their usual inset. Start with Obsidian Gallery and offer Smoked Walnut,
Atelier Oak and Archival Slate. Shelf Studio can tint the fascia, back wall and light independently.
Offer gallery, candlelight, daylight, LED strip, fairy lights and off, with adjustable intensity.
Omitted or null tints restore preset colours. Keep density, decor and leaning independent.

Engrave the fascia with carved lettering, brass foil or a plaque. Offer italic, mono or serif type
and left, centre or right alignment. Position each sticker by its centre on the wall or fascia.
Normalise both axes to `0..1` from the target's top left to bottom right so placement survives resizing.
Give each sticker an ID unique within its shelf. Render engraving and badge text as plain text.

Build 3D hardcovers with a recessed hinge, cream page edges and soft contact shadows.
Use the full dustjacket when available and matte linen with the title and author when art is missing.
Reserve the full jacket width for Face-Out (`display: "face"`) and keep it visible at rest.
Spine-out books use automatic lean for `lean_deg: null`. Keep custom binding colours across devices.
Use these eight buckram swatches for new bindings.

| Cloth | Base / shade | Cloth | Base / shade |
| --- | --- | --- | --- |
| Oxblood | `#693c42` / `#40252a` | Petrol | `#365354` / `#213334` |
| Rosewood | `#744451` / `#452831` | Moss | `#485544` / `#2b3429` |
| Aubergine | `#534152` / `#322733` | Tobacco | `#665343` / `#3e3229` |
| Midnight | `#354858` / `#202c37` | Graphite | `#474746` / `#2b2b2a` |

#### Portable shelves

One [`.folio-shelf.json` file](shelf/example-shelf.folio-shelf.json) represents one physical shelf in slot order.
Validate UTF-8 JSON against the [`folio.shelf.v1` schema](shelf/folio-shelf-v1.schema.json) before changing anything.
Limit files to 5 MiB, shelves to 2,000 slots, stickers to 40 and engravings to 80 Unicode code points.
Write required design fields even at their defaults. Colours use exactly `#RRGGBB` with case-insensitive hex digits.
Exclude credentials, private paths, borrower details, account IDs and book files. Marginalia defaults to
`""` and requires explicit export consent.

Use `""` for missing or private artwork, an exact manifest `/covers/<filename>` or a public HTTPS cover URL
of at most 2,000 characters. Never fetch during validation. Reject userinfo, secrets, traversal, IP literals
and local hosts. For [SSRF protection](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html),
fetch only from approved providers on port 443, verify all resolved addresses are public and connect only to
a verified address. Disable redirects and never forward cookies or library credentials.

Preview the design, book count, duplicates and unavailable art before confirmation. `theme_only` applies
just the design to the chosen shelf, preserving its name, room and books. `new_shelf` creates a separate
shelf and ordered copies with fresh IDs. Never move or replace existing books. Cancellation or failure leaves
the library unchanged.

### Clubs and wire API

[clubs-poll-contract.json](api/clubs-poll-contract.json) defines the canonical REST bodies and SSE events.
Keep snake_case on the wire. Translate to local models at the client boundary.
Poll responses include the viewer's selection, each option's voters and matching counts.

- Select another option to move the vote. Select the active option again to unvote.
- Prefer idempotent `DELETE /api/clubs/:id/polls/:pollId/vote` to clear, including retries.
- `POST` to that path with `{ "option_id": "opt-1" }` toggles a matching vote off. `{ "option_id": null }` clears it.
- Both return the updated poll with 200. Use the DELETE example for a cleared POST result.
- Disable voting for closed or expired polls. On 409, refresh the poll and discard optimistic changes.
- For SSE, send the named `event` and JSON-encode `data` with matching `type` and `club_id`.
- Refresh viewer-specific state on `poll_updated`. Never reuse another member's selection.
- Gate spoilers by the viewer's progress. Withhold hidden bodies, quotes and chapter text in REST and SSE.
- Show a spoiler placeholder until eligible. Check previews, notifications and accessibility labels too.

## Native OS idioms

Never transplant controls, navigation or surface treatments between OSes.
Share action names, state and hierarchy. Use the OS's own gestures, focus, feedback and dismissal.

### Apple · iOS, iPadOS, macOS and Duo

- Use system Liquid Glass where supported and native materials elsewhere. Respect Reduce Transparency.
- Use `FolioCornerMetrics` for concentric corner insets. Derive the inner radius from the outer radius and inset.
- Use `TabView` and `NavigationSplitView` as space allows. Preserve selection when panes collapse.
- Use a native `Picker` or `Menu` for choices. Keep confirmation and cancellation in their native placements.
- On macOS use `FolioSheetActions` with a 36pt footer, ⌘↩ to confirm and Esc to cancel.
- Make Sign in with Apple full-width and equally prominent alongside the other enabled providers.
- Never import Material ripples, Android rails or a CSS imitation of glass.

### Android

- Use Material 3 tonal `surfaceContainer*` roles for elevation and Compose ripples for interaction.
- Use `ModalBottomSheet` for sheet tasks and M3 menus for choices. Keep actions above the IME.
- Use `NavigationBar` on compact layouts and `NavigationRail` when space permits.
- Provide at least 48dp touch targets and preserve predictive back through menus, sheets and navigation.
- Use Jetpack WindowManager for foldables. Keep content and controls clear of a separating hinge.
- Never copy Liquid Glass, macOS footer metrics or Apple keyboard conventions.

### Web

- Use CSS glass with a legible opaque fallback, hover feedback and visible `:focus-visible` rings.
- Use portaled `<FolioSelect />` for dropdowns. Raw `<select>` is banned.
- Support arrow navigation and Enter. Escape dismisses the open menu before its enclosing dialog.
- Give ARIA modals an accessible name, modal semantics, initial focus, a focus trap and Escape dismissal.
- Restore focus to the opener. Keep all actions keyboard-accessible and usable without hover.
- Never fake native tab bars, sheet chrome or touch feedback.

## Review a change

Run `node spec/tools/verify-spec.mjs` from the repo root. Resolve drift before capturing.
Use the same scenario IDs, demo state, text size and motion settings for each capture.
Compare native results side by side, then compare each platform to its own reviewed baseline.

```sh
node spec/tools/contact-sheet.mjs --input captures --output review.html
```

Place `<id>.png`, `.jpg`, `.jpeg` or `.webp` in any of `captures/{web,macos,ios,android}/`.
The board discovers IDs by filename. Supply `captures/scenarios.json` to set order and include absent rows.

```json
{
  "commit": "61c9926",
  "spec": 1,
  "scenarios": ["reading.finished", { "id": "clubs.poll.unvote", "title": "Vote removed" }]
}
```

A plain ID array also works. Pass `--scenarios spec/fixtures/reading-states.json` to compare every reading state.
Each platform can supply `metadata.json` with its own `commit` and `spec`.
A missing or different spec against a declared target, or explicit `"stale": true`, flags the column.
Add `captures/baseline/<platform>/` to mark new or byte-different files as changed for that platform.
Without that folder the board skips byte comparison. The filter includes missing, changed and stale rows.
Open the standalone HTML locally. Select a capture to enlarge it and press Escape to return.
Record intentional differences in review. Never silently approve, regenerate or overwrite a baseline.
