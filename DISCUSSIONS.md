# Open discussions

These are product decisions for future discussion, not authorization to implement them. The accepted foundation remains local-first Markdown editing with visible syntax, SvelteKit, Svelte, CodeMirror, Tauri, Dexie persistent IndexedDB, and Dexie Cloud. Current behavior and technical contracts live in [README.md](README.md) and [AGENTS.md](AGENTS.md). Technical defects and evidence limits should be tracked separately from these product choices.

When a topic becomes actionable, link its individual GitHub issue here. Record a decision in the appropriate current guidance and mark the topic resolved instead of duplicating accepted policy indefinitely.

## Branding, terminology, and identity

**Scratchtree** is the accepted name, with “Fast Markdown notes, organized into note trees” as its description. Use note, note tree / tree, parent, sibling, and child note. Root is the top navigation destination. Library refers to all stored data; use notes, Root, or editor in their specific contexts. The [branding record](docs/branding/README.md) preserves the terminology and selected icon family.

Release builds use the permanent identity `tech.barbajoe.scratchtree`; ordinary Preview and explicitly authorized disposable identities stay separate. Current-only storage/backup contracts remain. Alpha compatibility is not promised; actual notes still need a deliberate private backup and transfer. Historical alpha releases can be removed once the new package and private recovery path are verified. The application now offers System, Light, and Dark appearance, with a device-local preference separate from notes and backups. Platform icon containers and future icon/style refinements remain open, including alternate icon treatments for each appearance.

## Styling experiment

The desktop interface uses locally authored CSS; no desktop styling library is selected. The separate landing page uses `@barbajoe/css-lib`. Compare it with an experiment using `@barbajoe/css-lib`, including interaction fidelity and maintenance costs, before deciding whether adoption helps.

## Cross-parent movement

Dragging a note or sibling selection onto a sidebar tree moves the notes into that tree. Selection across different parents remains open. See [the current editor commands](README.md#capture-and-edit) for sidebar drops, sibling rearrangement, and the Move dialog.

## Keyboard selection and batch actions

Current [selection and batch commands](README.md#capture-and-edit) draw on [Apple’s selection guidance](https://support.apple.com/guide/mac-help/select-items-mchlp1378/mac) and [WAI-ARIA guidance distinguishing focus and selection](https://www.w3.org/WAI/ARIA/apg/practices/keyboard-interface/#kbd_focus_vs_selection). Interactive note cards retain their content and button semantics.

## Sidebar search

Resolved. Use immediate results and a match-in-context preview for long notes. Mac and Arch experiments favored this over a fixed typing delay. The [editor guide](README.md#capture-and-edit) records matching, result limits, navigation, and in-place editing.

## Tabs and pinning

Resolved for quick access. The [Favorites and groups rail](README.md#favorites-and-groups) holds links to notes and trees alongside Details. Dragging entries reorders or moves group memberships. Separate view history for each entry and group renaming remain open.

## Dedicated to-dos

Completion is item metadata toggled with X, not a separate task system. Decide whether a dedicated to-do view is useful and how it relates to existing items and completion.

## Custom colors

The current picker offers nine fixed colors and Reset. Decide whether arbitrary colors are useful and how they would fit the storage contract and accessible picker.

## Trash purge

**Accepted.** When a signed-out device rejoins, an explicit permanent deletion takes priority over a competing saved edit to the same notes in Trash, including changes to text, completion, or color. Check the original identity and tree structure against the pulled library. Refuse a request when the pulled state already shows a restore, replacement, move, or changed subtree. A restore that arrives after the last check can lose to the in-flight permanent deletion. Only the originally captured IDs are purged. A new child that reaches the shared library remains available as a separate Trash root if its parent is purged, regardless of delivery order. If a signed-out device rejoins with an unpublished capture under a purged parent, retain the source in device recovery. Preserve unconfirmed input for recovery without bringing a deleted note back. A normal permanent deletion does not create a safety backup.

**Accepted.** Notes become eligible for automatic permanent deletion after more than 180 days in Trash. Preserve each descendant’s retention window and use the saved dates after a backup restore. Local-only notes catch up when opened. In the catalog sync protocol, the next authorized online editor catches up after all devices have been closed. The V8 scheduled job and its heartbeat remain limited to V8 libraries. Keep manual Delete in Trash available. [Configuration and verification](docs/TRASH-MAINTENANCE.md)

## Accounts and synchronization

See the [current sync and backup guidance](README.md#accounts-and-synchronization) for the Mac and web subscription rollout and its evidence limits, and the [alpha.5 transfer procedure](README.md#transfer-from-alpha5) for older notes.

Personal sync is planned for the web editor and direct-download Mac. Local writing and backup stay free. The launch billing provider is Paddle. Standard costs US$2 monthly or US$18 annually. Generous costs US$3 monthly or US$20 annually and includes the same access.

A new card-free trial lasts 14 days (336 hours) from the moment the person's first library is confirmed usable. Keep previously issued deadlines. Let people subscribe early and keep the full trial. Show the first charge date before confirmation. Collect nothing at early checkout and start paid billing when the original trial ends. Canceling before the first charge preserves the rest of the trial. Without a subscription, the trial ends without a charge.

**Accepted checkout flow.** Keep plan selection, the first payment date, and one short cancellation deadline in Account & plan. The separate Scratchtree checkout page in the browser collects billing country and postal code and explains the 30-minute Paddle cancellation lock. Paddle collects the card. Allow more than 62 minutes for a new setup and close payment entry one hour before billing. Keep the full trial. Verify the final flow in Sandbox before enabling early checkout.

Use the approved Scratchtree domain for payments. The browser checkout at `/payments/` accepts the signed-in app’s short-lived handoff. The independent `/pay/` page opens existing Paddle transactions without an app session. Specify that page on ordinary and cardless setup transactions. Use Paddle’s customer portal for management and failed-payment recovery. Keep the merchant default unchanged. Verify provider-generated links before launch.

For a verified scheduled subscription, keep sync available while the first charge is being confirmed, for at most 10 minutes from its original due time on new trials. Older trials keep their two-hour window. A failed first charge ends this allowance immediately. The allowance never moves the trial or billing dates, extends recovery, or grants paid updates. While collection is unresolved, keep payment management available and hold duplicate purchases. Allow seven days from the first failed renewal in a billing period and 180 days to recover the cloud copy after coverage ends. Keep the sole private alpha account's lifetime grant independent of billing.

Use available Dexie evaluation days for new accounts. A trusted scheduled first payment, verified paid coverage, or renewal grace qualifies for a production seat. Bridge exhausted evaluation time during eligible setup or a promised trial. Keep access through a canceled trial. Only return a seat after coverage clearly ends and Scratchtree can prove it assigned that seat. Preserve the recorded evaluation balance and independently managed accounts. [Seat operations](deploy/seats/README.md) are isolated from billing and note synchronization.

### Saved text and sync storage

**Accepted for the new storage architecture.** Measure the UTF-8 bytes of saved Markdown, including tree text and retained Trash. Exclude drafts, recovery, and sync metadata. One MB is 1,000,000 bytes. Sync includes 32 MB plus 4 MB at no charge without expiration. Keep technical limits separate. The existing V8 safety ceiling still applies until the replacement and recovery paths are proven.

Put signed-in storage notices only in **Help & support**, immediately above the version divider. Use the larger of the local and last confirmed amounts. Show nothing below 28 MB. Show the approach to 32 MB, use of the included extra space at 32 MB, the warning at 35 MB, full storage at exactly 36 MB, and paused sync above it. When a reduction fits but still awaits confirmation, distinguish waiting from paused. Every notice has a close button and **View Storage**. Dismissal lasts for the current stage and sync session, including across panel toggles. The Help toggle shows a single dot for active notices whether the panel is open or closed. Use blue for information or running troubleshooting, amber for almost full, and red for full, paused, waiting for confirmation, or a diagnostics save alert. Show the most urgent color and describe all active reasons in the tooltip and accessible description.

A full library can be up to date. Above the allowance, preserve local editing and exports, queue outgoing work, accept safe reductions, and resume when the changes fit. Keep the pending sync state until confirmation, even if the notice is dismissed. Check the current local amount before starting checkout. An app check alone cannot enforce account-wide admission.

**View Storage** opens a read-only dialog with local usage, the Trash share, last confirmed cloud usage when known, and the amount to free when applicable. Close is its only action. Open it from **Help & support → Library** or from the storage notice. Show **Account & plan** in Library when signed in. The separate **Storage history** diagnostic compares measurements over time.

**Accepted backup navigation.** Keep just **Export backup** and **Restore backup** as the regular sidebar backup actions. Retained copies and interrupted recovery belong inside Restore backup when available. Keep replacement notices actionable, continue accepting compatible V8 imports, and preserve verification before removing an older copy. Defer cleanup tools and optional additional paid storage.

### Moving a synced library to the new storage format

**Accepted for the initial migration.** Use a controlled cloud-only transfer for the single existing account, followed by two clean installations. Finish sync on every device, preserve wanted private work separately, export one complete personal V8 backup, and confirm sign-out and shutdown. Stop the scheduled Trash job and every other legacy writer. Verify an independent cloud archive against the export before separately authorized device cleanup. Preserve the original V8 rows, require exact readback before release, and verify the first fresh sign-in before the second. A later return to V8 requires separate review of all new work. Keep the [cloud-only and paired rehearsals](tests/scale-app/upgrade.md) isolated from release builds. Installation alone must never start a transfer.

### Changing Catalog sync from blocks to records

**Selected for the next coordinated upgrade.** Retain Dexie, the library identity, device profiles, local drafts, and the existing editor experience. After sync, backup verification, and a coordinated shutdown, append the first record revision to the verified block history. Keep the old journal. Upgrade one closed Mac at a time in place, retaining sign-in and verifying both directions before distribution. Follow the [upgrade rehearsal](tests/scale-app/records/coordinated/README.md) and [release safeguards](docs/RELEASING.md#catalog-block-to-record-upgrade). This decision leaves the release, live transfer, and any rollback subject to separate approval.

### Long plain-text previews

**Accepted for very large plain-text notes.** A collapsed card may render only its opening text. Expand the card for full browser Find, text selection, and screen reader access. Scratchtree Search, Copy Markdown, Expand, and editing use the full source.

### Agreed sync account screens

1. **Sign-in.** Show a numbered two-step sequence for email and code. Show only the current field. Put Change email at the left of the verification footer, styled like Cancel.
2. **Trial.** Show the trial deadline and free local editing. Put the Standard and Generous monthly and yearly prices in an expandable comparison table. Explain the first charge before early subscription.
3. **Subscription.** Use a compact plan summary with one relevant date for renewal, first payment, or the end of coverage. Keep Manage subscription prominent.
4. **Payment failed.** Keep the plan summary, show the grace deadline and payment action, and explain that notes remain editable on this device if sync pauses.
5. **Sync paused.** Show the recovery deadline while the cloud copy is recoverable and explain that local editing and export remain free. Expand the plan table after an unpaid trial. After a paid subscription, preselect the previous plan when available and collapse the table. Require explicit checkout confirmation. When the recovery period ends, remove the recovery promise, report only verified availability, and preserve local work.

### Distribution and support

Host pricing, privacy, terms, refunds, and support pages on the download site. Link to support from the Mac Help menu and the Arch account dialog. Verify paid sync on the packaged Arch build before advertising it there. Plan RevenueCat integration and purchase restoration ahead of native storefront releases. Precise cutoff for an already-open connection is tracked in [issue #113](https://github.com/Barbacoa08/scratchtree/issues/113). Invitations, sharing, note version history, and historical backups remain open.

## Native sign-in and status wording

Keep the normal sign-in flow to email and code. Explain any necessary macOS authorization for the app's protected device sign-in key before the system prompt, and use recognizable app naming. Preserve existing keys and their access controls; changing a confusing label must not reset authentication material. When opening a saved Mac session, the startup screen names the Keychain item before access and keeps waiting for that attempt to settle. If opening succeeds, the editor opens automatically. After a failed open, Try again starts a fresh attempt, and the separate local notes option is visible below a divider with its effect on future launches explained. A separately identified native first-run build completed user-verified email/code sign-in and same-build reopening without Keychain prompts. That result does not establish trust across rebuilt ad-hoc updates or repair the earlier Preview key. The accepted friendly system-item name is **Scratchtree sign-in key**. Its native implementation remains under investigation: changing the displayed name must preserve the existing key, trusted applications, allowed operations, and other access settings. The in-app explanation describes that item-scoped purpose without implying access to the entire Keychain. Stable signing and any separate test identity remain separately authorized decisions.

See [the current workspace and sync guidance](README.md) for Details, local saves, confirmation, and recovery.

## Arch Linux distribution

Each release includes the experimental Arch Linux x86_64 package and the Apple Silicon DMG. The [Arch Preview guide](docs/ARCH-PREVIEW.md) covers signed-out local use, X11 smoke-test evidence, and installation. AUR, AppImage, and broader desktop acceptance, including Wayland, remain open.

## Mobile companions

Mac comes first. Future iOS and Android companions are intended primarily for viewing, copy/paste, and short Markdown capture. Tauri is preferred, with Capacitor as a fallback if mobile friction warrants it. Decide the mobile scope and validate platform/editor constraints separately.

## Developer ID signing and notarization

**Accepted.** Use local Developer ID signing, Keychain-held credentials, Apple notarization, and a stapled ticket for the direct-download Apple Silicon DMG. Follow the [release guide](docs/RELEASING.md) for each new package. The [signed release transition](https://github.com/Barbacoa08/scratchtree/pull/58) records a clean install and a signed-in upgrade smoke test. The full isolated upgrade test remained pending.

## Desktop updates

**Accepted.** On configured Mac builds, put **Check for Updates…** in the Scratchtree menu below **About Scratchtree**. Local-only users check manually. During the private alpha, every signed-in user with sync enabled on that Mac gets automatic checks when the workspace loads and at the top of each hour. No device setup is required. In billing-enabled builds, automatic checks require sync and active paid or lifetime coverage. Show **Update available** near the bottom of the left panel, above the account action, with the offered version and a full-width button. Installation requires an explicit choice and a successful save. The direct-download Mac app uses a signed updater archive and offers the DMG for manual installation and recovery. Arch Preview uses pacman or the manual package download. The browser editor's **Check for updates** action has its own [deployment workflow](docs/RELEASING.md#web-editor-deployment).

See the [release guide](docs/RELEASING.md#desktop-update-candidates) for verifying each new offer.

On Mac, **Review update** opens the confirmation dialog. Available release notes appear directly in the dialog, above **Later** and **Update and restart**.

After relaunch, apply the saved Mac window frame before revealing the editor or a single **Opening your notes…** view. Keep the Keychain explanation in that view when opening a saved sync session. Open the editor as soon as notes are ready. If the initial server check takes longer, show **Checking sync…** in expanded Details, followed by **Up to date** after confirmation.

## Arch package signatures

**Accepted.** Use a dedicated OpenPGP key and a pacman repository with signed packages and indexes. Provide a one-time fingerprint check and repository setup. Keep release signing private keys outside Git, CI, and release assets. Prove trusted installation, rejection paths, and saved notes and drafts across a package upgrade with disposable keys and profiles. The signed repository is hosted as a standalone Netlify project. Pacman can update the Preview after one-time key and repository setup. Enabling the Arch in-app update feed remains a separate decision. [Arch setup](docs/ARCH-PREVIEW.md#signed-repository-setup) · [Signing workflow](docs/RELEASING.md#stage-a-signed-arch-repository-snapshot)

## Mac App Store distribution

**Planned for later.** Continue direct distribution through GitHub and the website for the current release path. Evaluate App Store signing and review requirements, sandbox compatibility, and how users would move notes or reconnect synced accounts when the store edition is in scope.

## Diagnostics and support

**Accepted.** Help & support is a right panel with local troubleshooting, Privacy & diagnostics, and the current version. Under Privacy & diagnostics, show four full-width buttons at least 44px tall with icons and chevrons. Sharing preferences, History, Storage history, and Contact support open their own identically titled dialogs directly. Center app dialogs horizontally with the top edge 32px from the top of the window. Grow downward to at most 80% of the window height and scroll longer content within the dialog. Keep shortcuts in Details and updates in their existing location. Favorites and Details meet at one divider. Right panels open independently above 1,050 pixels. At narrower widths, including 1,050 pixels, keep the leftmost open panel, switch directly between panels, and allow all panels to close. Widening keeps the current choice. Keep Start and Stop stationary. Stop opens results, while timeout offers review without interrupting work. Only an explicitly started session records workspace actions and input methods. Exclude individual keys, note text, identifiers, and screenshots. Never send an action history automatically. Keep sessions and recent problems separate in History, with one clear action. Show local storage comparisons separately from sharing choices. Support accepts any explicitly checked sessions and an optional reply address per request. Show the selection count above the list and start each request with nothing selected.

**Accepted sync diagnostics.** Keep work pending until a receipt, the expected outcome, and the current shared view have been verified. Group repeated automatic failures by cause until recovery. Separate a manual retry, a changed cause, and a new failure after recovery. Warn once on a slow foreground sync or lost foreground connection. Ordinary background suspension, closing to hide the app, local-only use, sign-out, and paused sync access stay quiet. Keep real validation and save failures actionable. See [timing and reporting](docs/DIAGNOSTICS.md).

Give health, storage, and approximate location independent opt-ins, with Share all, No thanks, and Stop sharing. Use approximate country and state or province during ordinary use for product planning only with location consent. Keep automatic geography out of health, storage, and support reports. Verify provider isolation and privacy before activation. Use Sentry Developer with no incremental spend. Verify retention before activating delivery. Explain the applicable limits for summaries, location samples, errors, support messages, and attachments without provider or plan names. See [provider and verification requirements](docs/DIAGNOSTICS.md). Keep Cronitor/monitor.io for the scheduled Trash heartbeat. Remove its unused landing page integration.

The [landing page](website/README.md#website-privacy) uses the existing Sentry health project with separate website choices for performance, usage, and approximate location. Open without a banner. Enable all three by default for new visitors. Keep the five links on the left and the credit on the right, wrapping when needed. Place Analytics preferences below them with immediate controls and Stop sharing. Honor prior declines, Global Privacy Control, and Do Not Track. Limit usage to views and the web, Mac, and Arch links. Never share consent with the editor or add automatic interaction recording. Offer the verified implementation to Our List for independent evaluation.

## Other repository decision

No public license has been selected. Choose one separately before representing the project as licensed for reuse.
