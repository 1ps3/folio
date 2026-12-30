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

Use the registered `FolioPageHeader` pattern for all six sibling destinations: **Journal**, **Library**, **Dig Next**, **Add Book**, **Ledger** and **Clubs**.
Align the eyebrow, title, divider and first control row to the same leading inset (never offset the title with a leading badge or dot).
The Web uses these CSS pixel values at normal text size.

| Compact inset | Wide inset | Eyebrow → title | Title → rule | Rule → controls |
| --- | --- | --- | --- | --- |
| 16 | 36 at 768, 40 at 1024 | 6 | 16 | 18 |

Keep the order and relative gaps on native screens. Account for safe areas and native bars once.
Keep secondary action rows below the divider rule so wrapped buttons never inflate `Title → rule`.
At large text sizes let controls wrap below the title. Keep the primary action reachable.
Use a single mobile navigation bar on compact screens; never stack a duplicate top tab strip above a matching bottom tab bar.
Switch across Journal, Library, Dig Next, Add Book, Ledger and Clubs at fixed width to spot a jumping baseline.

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

### Unified Wall + Canvas Library Creator (`folio.room.v2`)

Library is a full-viewport room. Journal remains the Reading Desk. A bookcase and a free canvas
share one coordinate system, selection and undo history. Use the [v2 schema](room/folio-room-v2.schema.json)
for a whole room. Keep [portable shelves](#portable-shelves) available for single-shelf exchange.

#### Reading Mode and Edit Room Mode

Open in **Reading Mode (locked)**. Pan, zoom, fit the room, jump to Now Reading or open a book's
3D Inspector. A drag on the wall moves the camera. Books, furniture, lights and decor stay put.
Use the shared Find, Continue and Read rules even when a snapshot has a cover.

**Edit Room Mode (unlocked)** adds selection, handles, alignment guides, magnetic seams, undo and redo.
Offer Build, Lights, Engrave & Finish, and Props & Stickers. Preview a drop before committing it.
Allow a floating ledge, two-tier bay or horizontal stack pedestal anywhere there is space.
Locking clears the selection and placement tools. Camera, gesture and history state stay local.

| Preset | Starting layout |
| --- | --- |
| `study_alcove` · [Study Alcove Hybrid](room/example-study-alcove.folio-room.json) | 2×2 smoked walnut cabinet, After Midnight LED ledge and separate 384-unit Bedside Stack with fairy lights and a brass candlestick |
| `grand_wall` · Grand Bookcase Wall | Three joined bays, two tiers, six spotlit shelves |
| `collectors_canvas` · Collector's Canvas | Staggered ledges and a stack against Warm Obsidian |
| `blank_studio` · Blank Studio | One free First editions ledge, ready to furnish or remove |
| `custom` · [Midnight Conservatory](room/example-midnight-conservatory.folio-room.json) | Community blueprint with six emerald and brass shelves, plaque lettering and a pinned cord |

Treat `preset_id` as provenance. Restore the saved arrays exactly, including an empty room.

#### Coordinates and Auto-Cabinet Joinery

Use world units before camera scaling, positive right and down. `grid_unit = 24`, `tier_pitch = 288`,
`bay_width = 456`. A shelf's `(x, y)` marks the left edge of its ledge at the top of the fascia.
Its bay spans `[x, x+w]` and `[y−254, y+34]`. Grid snap rounds to the nearest 24. Preserve fractional
coordinates when snap is off. For a magnetic drop, preview the nearest unoccupied connector within
`clamp(40 / zoom, 29, 67)` units and commit its exact coordinates.

Derive cabinets after every edit or load. Use a strict quarter-unit tolerance on each comparison.

```text
close(u, v) = abs(u - v) < 0.25
beside(a, b) = close(a.y, b.y) and (close(a.x + a.w, b.x) or close(b.x + b.w, a.x))
stacked(a, b) = close(a.x, b.x) and close(a.w, b.w) and close(abs(a.y - b.y), 288)
connects(a, b) = a.id != b.id and a.joinable and b.joinable and (beside(a, b) or stacked(a, b))
```

- Build connected components of this undirected graph. Singletons float. Stack pedestals start
  with `joinable: false`. Detach disables joining. Moving a bay clear of its neighbours breaks its seams.
- For each joined tier draw a recessed paneled back from `y−254` to `y`. Emit fluted pilasters
  at both x edges from `y−254` to `y+34`. Draw one shared post on a common edge.
- Emit a crown cornice at `y−254` only without a matching shelf one pitch above, and a baseboard
  at `y+34` only without one below. Match x and width with `close`. Keep stepped tops and bottoms.
- For each trim kind sort segments by fixed axis then start. Merge when axes are close and the
  next start is at most 0.25 past the previous end. Keep the first wood colour. Posts are 38 wide
  with 3 units of overrun at each end. Horizontal trim extends 24 past each end. The crown runs
  from its axis −59 to +1, the base from −1 to +39. Study Alcove yields three continuous posts,
  one crown and one baseboard.
- Resize widths on the grid within 288–624. Resize the entire aligned column from the chosen edge,
  translate adjoining bays on that side and scale attached object and pin x offsets by `new_w / old_w`.

#### Surfaces and light

| Control | Choices and starting colours |
| --- | --- |
| Wall | Espresso Plaster `#2b211e`, Smoked Walnut Paneling `#38261e`, Deep Forest Library `#132d26`, Warm Obsidian `#19171a`, Chalk Linen `#bfab93` |
| Material | Smoked Walnut `#493427`, Natural Oak `#aa784f`, Espresso Lacquer `#2f2424`, Brushed Brass `#a8824b`, Chalk Stone `#c4b8a3`, Custom Color `#744432` |
| Fascia | Gold Foil (`foil`), Blind Carved (`carved`), Brass Plaque (`plaque`), Rosewood Ink (`ink`). An empty name hides the engraving. |
| Per-shelf light | Off (`off`), Under-LED Strip (`led`), Overhead Brass Spots (`spot`, at 18%, 50%, 82%), Draped Fairy Lights (`fairy`), Candle Glow (`candle`) |

Save wall `tint`, shelf `wood`, `light_color` and integer `light_power` (0–100%) independently.
Start at warm amber `#ffcd88` and 82%. Keep colour and power when switched off.
A shelf's fairy lights follow its width. User-pinned cords live separately in `strings`.
Each endpoint has its own anchor. From the left pin to the right, interpolate x and y linearly
for `t` in 0–1 and add `sag × (cosh(1.1) − cosh(2.2t − 1.1)) / (cosh(1.1) − 1)` to y.
The midpoint drops by exactly `sag`. Space `clamp(round(distance / 29), 4, 95)` bulbs evenly in t,
centred in their intervals. Use the cord's own colour and power.

#### Smart Shelves + Manual Override

Use a stable, portable `book_ref` per copy. Keep catalogue membership separate from visual placement.
Run the same flow on import, catalogue changes and rebinding.

1. Reserve explicit `book_overrides` first. Preserve shelf, zero-based order, pose, binding style and
   ribbon across every flow. A null shelf pins a copy to **Unshelved**. Break order ties by override
   array order. A manual move writes an override. Releasing it returns that book to auto-flow.
2. Process remaining books in stable library order. Prefer a matching `currently_reading` shelf for
   Now Reading. Then match `shelf_id`, `room_name` or `tag` against the book's catalogue metadata
   using exact `bind.value`. The source shelf ID in a binding belongs to the catalogue.
   `unassigned` accepts books without a catalogue shelf. `manual` takes only deliberate placements.
   Use an empty value for bindings without a parameter.
3. Among equally eligible shelves choose the lowest placed count divided by width, then the earliest
   in `shelves`. Fill free slots in order, skipping reserved positions. Default to `spine` on a shelf
   and `stack` on a pedestal. Send unmatched books to the Unshelved tray. Never drop or duplicate a book.
4. Removing a shelf sends its books to the tray. Convert its object and pin offsets to world coordinates
   and clear their references. Undo restores the shelf and its attachments together.

**Blueprint check.** Pour [the demo library](fixtures/demo-library.json) in listed order into Midnight
Conservatory. Set Monte Cristo as Now Reading. Give Gatsby and Mrs. Dalloway the tag `Classics Archive`,
Dracula the tag `Gothic Corner` and Moby Dick the room `Study`. Give those five a catalogue shelf
and leave the other three unassigned. Expect Monte Cristo in Midnight Conservatory, Gatsby in Glasshouse,
Mrs. Dalloway in Botanical Studies, Dracula in Moon Garden, Moby Dick in The Atlas and the last three
in Starlight. Move Dracula to Glasshouse, set a ribbon and repeat. The override survives.

#### Book Craftsmanship Contract

Pack around fixed props and quote cards, with 27 units of side clearance in a cabinet and 17 on
a floating ledge. Seat books at `y−7`. Fit the row with one uniform scale. Preserve artwork, letterforms,
tooling and shadows across poses and zoom levels.

| Pose | Construction |
| --- | --- |
| Upright (`spine`) | Keep the true height and thickness. Shape a round back with folded caps. Measure the actual font after loading and reduce type size to fit. Never stretch either axis independently. |
| Face-out (`face`) | Reserve 0.662 × height for the volume. Match the jacket, 6-unit fore-edge and 1.5-unit rear board at shared vertices. Inset the leaves 2 at head and tail. Keep the full cover visible. |
| Leaning (`lean`) | Pivot 9° about the supporting bottom corner, flush to the ledge. Lean toward the taller adjacent upright or face-out book, left on a tie. Make contact at the lower of its top and the tilted inner corner. Parallel spines advance by thickness / cos(9°). Supply a brass bookend on the right for a solo lean. |
| Flat (`stack`) | Stack in bottom-to-top order while combined thickness stays below 211 units. Use one vertex-locked 16×10 oblique projection, offset (+16, −10) from the spine to the back. Overhang the recessed ivory pages with 2.8-unit boards, inset leaves 1.5 and show woven silk headbands. Cast each shadow onto the volume below. |

Use raised bands (`raised_hub`), a paper ticket (`pasted_label`), spare rules (`modern_cloth`),
decorative tooling (`ornamental`) or a slim poetry binding (`chapbook`). A null style inherits the
edition, with chapbook treatment for spines up to 34 units thick.

The **3D Inspector** uses the same jacket, spine, ribbon and binding on a rotatable hardcover.
Model both boards, recessed hinge, lining and page block. Pull from the actual pose and return to
the same slot. Offer a Turn book action alongside drag, restore focus and skip motion when requested.

#### All 26 Canonical Props, Stickers & Editable Badges

| Palette | Wire names and artwork |
| --- | --- |
| Shelf props · 11 | `candle` brass candlestick, `pillar` pillar candle, `lamp` ribbed desk lamp, `coffee` ceramic cup, `ivy` fern vase, `cat` seated black cat, `sphere` armillary sphere, `clock` mantel clock, `end` brass bookend, `box` keepsake chest, `print` framed art |
| Wall stickers & ephemera · 15 | `badge` custom text, `extra_plate` engraved brass plaque, `note` quote card, `due` due slip, `crest` bookmark, `sprig` pressed leaf, `wax` red seal, `folio_seal` Folio “f” seal, `moon` gold crescent, `moth` luna moth, `poppy` crimson flower, `star` brass star, `celestial` compass star, `cat_sticker` black cat, `cup_sticker` coffee cup |

A non-null `shelf_id` makes x and y offsets from that shelf. Null uses wall coordinates.
Rotate clockwise in degrees and scale uniformly around a prop's bottom centre or a sticker's centre.
Seat props 6 units above the anchor. Snap stickers to fascia centre at local y = 17 and plaques to
an exposed crown at −284. Edit badge and plaque text, quote text and attribution. Offer parchment
and espresso badge variants. Use null for no variant.

#### Portable rooms and server sync

- **Full Room** includes sanitised book snapshots. **Blank Blueprint** requires `books: []`.
  Community exports also clear `book_overrides` to avoid sharing personal references. Preview
  the incoming layout and matches, then pour the recipient's library on confirmation. Cancel or
  fail without changing the library. Keep missing artwork empty and marginalia off by default.
- Enforce 5 MiB (5,242,880 UTF-8 bytes) before parsing. Validate the closed schema, Unicode code
  point limits, unique IDs within each of `shelves`, `objects` and `strings`, and all non-null shelf
  references including both pins and overrides. Reject unknown fields and invalid values without coercion.
- Prevent XSS by rendering every imported string as plain text, including labels, previews and
  attributions. Use text nodes or native text controls. Never evaluate imported markup, CSS or script.
  Apply the [portable shelf privacy and SSRF rules](#portable-shelves) to every snapshot. Never fetch
  artwork during validation or sync. Exclude secrets, file paths, account data and book files.
- Follow [room-contract.json](api/room-contract.json) in snake_case. `PUT /api/room` atomically
  replaces the authenticated library's room with the raw document. `GET /api/room` returns it under
  `room`, or null there when absent. `DELETE /api/room` clears only the layout. Both writes are
  idempotent. Expect 200 on success. Invalid input returns 400 and oversized input 413, preserving
  the previous room and catalogue.

#### Same Brand, Native Soul

- **Web** uses a floating glass dock, side inspector and keyboard access. E toggles editing,
  Space-drag pans, +/− zoom, 0 fits and F finds Now Reading. Escape cancels placement.
  Offer keyboard placement and undo/redo. Keep shortcuts out of text inputs.
- **Apple** uses Liquid Glass where available, native inspectors and snap haptics where supported.
  Give iPhone Tap-to-Place slots above, below, left, right or free, plus a half-sheet for editing.
- **Android** uses Material 3 controls and haptic snap feedback. Split canvas and rail across a
  foldable's panes, clear of the hinge. On narrow phones offer Tap-to-Place and a bottom sheet.

### Mobile Layout & Posture Contract

Mobile surfaces share one layout discipline across compact phones (`320–412dp` / `360–402pt`),
unfolded foldables (`>= 660–673pt/dp` Book / Duo portrait, `760+` wide) and tabletop hinges.

- **Safe areas and IME.** Account for status bar / Dynamic Island, home indicator / gesture bar and
  landscape cutouts once—never double-pad headers, sheets or composers. Match system status and
  navigation bar icon polarity to light Reader themes (Paper and Sepia). Keep focused text inputs
  and Confirm/Cancel footer actions reachable above the software keyboard on every sheet and chat
  composer. On Web, use `100dvh` and `visualViewport` (never `100vh` traps) and scope `overflow: hidden`
  strictly to Library `<main>`, never `html` or `body`.
- **Touch targets and mobile inputs.** Every primary and secondary touch control meets at least
  `44×44pt` on iOS and Mobile Web (`< 768px` or coarse pointer) and `48×48dp` on Android. When visual
  chips, icon pills or colour swatches are compact, expand their hit envelope (`contentShape`,
  `minimumInteractiveComponentSize` or hit padding) without crowding adjacent controls. On Mobile Web,
  all touch `<input>`, `<textarea>` and `<FolioSelect />` triggers compute at least `16px` font size.
- **Mobile Library Creator ergonomics.** Present one non-duplicative bottom dock on compact phones;
  suppress redundant Now Reading accessory bars while Edit Room Mode is open so the canvas keeps maximum
  height. Gate Tap-to-Place snap slots (`Left`, `Right`, `Above`, `Below`, `Floating`) to an explicit
  placement mode with a visible Cancel action, non-overlapping `>= 44pt/48dp` targets and automatic
  framing around the active bay and its slots. Continuously reserve the live measured height of the
  docked/half-sheet inspector plus active IME height when framing the room camera so the selected
  shelf's fascia and resize handles remain visible above the sheet and keyboard—never reset the camera
  to room overview on keyboard height changes.
- **Portrait, unfolded and hinge postures.** Preserve tab selection, navigation stacks, camera state
  and form/composer drafts across fold/unfold transitions without tearing down root shell identity.
  Keep interactive controls, Reader HUDs, Library Creator docks/inspectors, dialogs and grid columns
  strictly clear of separating vertical (Book / unfolded Duo portrait) and horizontal (Tabletop)
  hinges. Draw a hinge crease only where a physical hinge intersects the visible container, never
  across an IME-shrunk upper pane.
- **Accessibility and motion parity.** Keep `accessibilityReduceTransparency` opaque archival fallbacks
  on every Apple Liquid Glass surface, support Dynamic Type scaling on iOS, preserve Compose ripples
  and predictive back on Android, honour reduced motion across 3D book tilt/turns on every platform
  and maintain zero draw-phase allocations in Android custom drawing (`drawWithCache` / `remember`).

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
