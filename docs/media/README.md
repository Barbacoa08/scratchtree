# Scratchtree media

The README and landing page share the 1180 × 820 workspace screenshot. It shows the Release prep tree with a Markdown checklist in the inline editor, colored gutter markers, a TypeScript snippet, and the Details and shortcuts pane as it appeared in that build.

The short GIFs show sibling reordering and Back/Forward navigation between note trees. The silent WebM also shows writing and editing a note, expanding a long preview, assigning a color, and the color line beside a tree’s Expand and Collapse controls. Captions and pointer highlights are recording annotations. The mouse side buttons are simulated.

The workspace captures show the Scratchtree 0.2.6 browser fixture with an isolated in-memory library of synthetic notes. The captured source tree matches release commit `aefe2814b5433b39bda9baa22be901930f3f70f3`. Browser captures cover the illustrated interactions. Packaged app behavior, physical mouse buttons, and assistive technology have separate acceptance checks. The README uses [a separate Finder capture](mac-installer.png) of the 0.3.4 DMG.

## Note cards and Move

- [Wide note cards](note-column-1280.png) and [narrow note cards](note-column-640.png) illustrate the reserved space for timestamps and selected-note actions.
- [Move search with one result](move-search-one.png), [three results](move-search-three.png), and [many results](move-search-fifty.png) show the destination list. [No matching destinations](move-search-zero.png) shows the empty state.
- [Move confirmation](move-confirmation.png) shows the destination toast with Details closed. The [move](workspace-history-moved.png) and [Undo](workspace-history-undone.png) captures show note placement before and after reversing a move. These are feature captures, and sidebar controls can differ from the current editor.

## Compact editor status

The [sync warning](compact-sync-attention.png) and [completion](compact-sync-complete.png) show the same lower-right panel with Details closed. Both Chromium captures use synthetic notes and simulated server confirmation in the 0.4.9 development build.

## Favorites and groups

The [workspace view](favorites-groups-workspace.png) shows the Favorites and groups rail alongside Details. The [note context menu](favorites-groups-menu.png) shows the actions available on a selected note. Both screenshots use synthetic notes in the browser fixture.

## Desktop update previews

The [release guide](../RELEASING.md#desktop-update-candidates) illustrates the footer prompt, Mac confirmation, and Arch package-manager handoff. These Chromium browser captures show the development-only update fixture with synthetic notes and an example 0.2.9 offer. They were captured from `1a44101f85cd48f4f53480a1ca9109b47bc22b8a`. The Mac views use dark appearance at 1220 × 770, and the Arch dialog uses light appearance at 740 × 630. Packaged installation and production update availability have separate verification.

## Collapsed card alignment

These synthetic cards compare the 0.4.11 layout with the 0.4.12 fix at a viewport width of 1,270 CSS pixels. A collapsed card skips leading horizontal rules. Its tree icon or grip follows the first visible row. Expanding the card puts the control beside the first rule again. The final plain tree in each collapsed view provides a reference.

| State      | Chromium                                                                                                    | WebKit                                                                                                  |
| ---------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Note grip  | [Before](card-alignment/before-chromium-note.png) · [After](card-alignment/after-chromium-note.png)         | [Before](card-alignment/before-webkit-note.png) · [After](card-alignment/after-webkit-note.png)         |
| Tree icons | [Before](card-alignment/before-chromium-idle.png) · [After](card-alignment/after-chromium-idle.png)         | [Before](card-alignment/before-webkit-idle.png) · [After](card-alignment/after-webkit-idle.png)         |
| Tree grip  | [Before](card-alignment/before-chromium-hover.png) · [After](card-alignment/after-chromium-hover.png)       | [Before](card-alignment/before-webkit-hover.png) · [After](card-alignment/after-webkit-hover.png)       |
| Expanded   | [Before](card-alignment/before-chromium-expanded.png) · [After](card-alignment/after-chromium-expanded.png) | [Before](card-alignment/before-webkit-expanded.png) · [After](card-alignment/after-webkit-expanded.png) |

The [search excerpt before](card-alignment/before-chromium-search.png) and [search excerpt after](card-alignment/after-chromium-search.png) show the same search transition at 1,100 CSS pixels in Chromium. The corrected excerpt clears the previous body’s color line and keeps the tree icon colored.

## Quotes and formatted paste

The [before](markdown-clipboard/before.png) and [after](markdown-clipboard/after.png) Chromium captures show the same synthetic notes and clipboard payload. The saved note and composer both show a quote. The pasted link and bold text become editable Markdown when **Keep formatting on paste** is checked.

## Copying multiple notes

The [before](note-copy/before.png) and [after](note-copy/after.png) examples pair four selected synthetic notes in Chromium with a plain-text preview of the clipboard contents. The first two notes now have one blank line between them. The last two notes each contain two paragraphs, so the gaps before and between those notes are two blank lines wide.

## Note size and paste

[Warning near 1 MiB](near-limit.png) and [saving an oversized paste as Markdown](paste-limit.png) show synthetic notes in the 0.4.15 development build in Chromium. The desktop save dialog and browser download UI are outside these captures.

## Help & support indicators

These WebKit screenshots use synthetic storage measurements. The [open panel](help-notices/dark-urgent-open.png) shows how the red dot corresponds to the paused sync notice.

| Theme | No notice                               | Information                              | Almost full                                  | Sync paused                               |
| ----- | --------------------------------------- | ---------------------------------------- | -------------------------------------------- | ----------------------------------------- |
| Dark  | ![No dot](help-notices/dark-quiet.png)  | ![Blue dot](help-notices/dark-info.png)  | ![Amber dot](help-notices/dark-warning.png)  | ![Red dot](help-notices/dark-urgent.png)  |
| Light | ![No dot](help-notices/light-quiet.png) | ![Blue dot](help-notices/light-info.png) | ![Amber dot](help-notices/light-warning.png) | ![Red dot](help-notices/light-urgent.png) |
