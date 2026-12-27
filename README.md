# Audio Tagger

A customizable tag management system for Foundry VTT playlists.

![Foundry v13](https://img.shields.io/badge/Foundry-v13-informational)
![Foundry v14](https://img.shields.io/badge/Foundry-v14-informational)
![Version](https://img.shields.io/badge/Version-1.7.0-green)

## Overview

Audio Tagger is a comprehensive module for Foundry VTT that provides powerful tagging and organizational features for your audio playlists and individual sounds. Quickly categorize and find audio content with an intuitive tag-based system designed for Game Masters.

## Features

### Tag Management
- **Custom Tags**: Create unlimited tags with custom names, colors, and emoji icons
- **Tag Folders**: Organize tags hierarchically with folder mode
- **Shared Tags**: Copies share tag identity, name, color and audio assignments. Folder mode, children, position and compact view belong to each placement independently. Editing a copy changes folder mode only for that copy; removing a copy preserves the shared tag.
- **Compact Folders**: Use the chevron on a folder to switch between full controls and a compact preview of colored, clickable tag names. The choice is saved per client.
- **Scrollable Palette**: Tags scroll within the palette while the Wizard, Create Tag and sorting buttons remain visible below them.
- **Drag & Drop**: Reorder tags and move them between folders via drag-and-drop
- **Ctrl + Drag**: Copy a tag placement, including onto a compact folder header or beside another copy at the same level. Folder copies receive their own child placements. The Ctrl state when releasing the mouse determines copy versus move. Audio matching still uses the tag UUIDs along the clicked branch.
- **Optional Palette Search**: Each user can show or hide this field in Module Settings. Hiding it clears the palette query without changing audio search chips. Find tags with their parent folders, temporarily expand matching branches, and restore compact views on clearing. Dragging is disabled while this search is active.
- **Smart Color Presets**: Configurable color palette for quick tag styling
- **31 Default Tags**: Pre-configured tags for common use cases (Ambient, Battle, Forest, etc.)

### Audio Organization
- **Flexible Assignment**: Assign multiple tags to playlists and individual sounds
- **Tag Wizard**: Bulk tag assignment mode with visual indicators
- **Smart Playlists**: Auto-populate playlists based on tag selection (inclusive/exclusive modes)
- **Inheritance**: Sounds inherit parent playlist tags for hierarchical playback

### Search & Playback
- **Native Search Integration**: Find audio by tags using Foundry's built-in search
- **Multi-Word Search**: AND logic for multiple search terms with partial matching
- **Hotkey Playback**: Play first/last/random matching sound with configurable hotkeys (O, L, K)
- **Click Playback**: Click a tag to play a random matching sound from that exact folder branch. Alt + click adds a removable text search chip instead.
- **Exclusive Tag Playback**: Sequential/shuffle selections within a playlist use Foundry's Playlist.playSound directly. Cross-playlist and simultaneous/soundboard selections use a native document batch with the complete sound state, clearing old paused offsets as native sequential playback does. Native play buttons keep Foundry's playlist-mode behavior and do not enter the module's exclusive playback.
- **Persistent Search Chips**: Chips and typed audio queries survive native header replacements during playback. Tag matching extends Foundry's native search results; native callbacks handle row visibility, folder expansion and filtering. Replacement directory parts are filtered before insertion through the native part-sync lifecycle, without synthetic input events or a second module-driven search after playback renders. Combine chip names and the native audio search with AND matching. Removing chips leaves manually entered search text intact. Chips are independent in each directory window.
- **Tag Hierarchy Playback**: Nested folder tags filter sounds by full hierarchy chain

### Customization
- **Sorting Options**: Sort by name (A-Z, Z-A), brightness (dark/light), or custom order
- **Toggle Icons**: Show/hide emoji icons on default tags
- **Header Optimization**: Optional compact playlist headers
- **Notification Control**: Enable/disable notification messages
- **Multi-language**: English and Russian localization

## Reliability and compatibility

- Tags, hierarchy and appearances commit atomically in one tagState world setting. Legacy settings are read automatically until the first successful change and retained as an upgrade backup; they are not kept in sync afterwards.
- GM edits are serialized through Foundry's active GM using permission-checked User document flags. Stale requests are rejected; an unavailable authority times out without competing writes. Reload all connected GM clients after upgrading.
- Native-first integration: use Foundry's public document/playback APIs and render lifecycle wherever they satisfy the feature. Module code supplies tag matching and exclusive tag-triggered selection; it does not replace core audio controls, hold empty layout space or suppress core rendering. Search extensions and version-specific selectors stay in their adapters.
- Tag playback preloads through Foundry and skips superseded requests. Ordinary sequential/shuffle switching calls Playlist.playSound; exclusive cross-playlist changes use Playlist.updateDocuments with native diff/render defaults. Already-playing unpaused selections follow core behavior without forced synchronization. A failed request does not run separate stop/restore commands. Preloading reduces startup delay but does not guarantee sample-accurate synchronization or acknowledge readiness on every client.
- Search uses libWrapper when available, otherwise chained wrappers. Missing APIs preserve native search; extension failures restore native results.
- The palette follows the native Currently Playing block when pinned at the top. Playback, palette and playlist lists share the available sidebar height and scroll independently.
- Delete confirmation is independent of notification preferences. Palette search focus survives updates. The Wizard displays unsaved change counts and supports discarding drafts.
- Assignment deltas from secondary GMs are merged on the active GM. Audio commands use a separate transport lane so a slow preload cannot block edits or newer playback requests. A timeout means confirmation is missing, rather than proving the write failed.
- Imported tag metadata is validated; editor text is escaped and colors are normalized. Invalid imported entries are skipped without aborting the remaining recovery.
- Deleted tag UUIDs remain as tombstones in tagState. Cleanup attempts every affected document; startup recovery retries stale assignments without recreating deleted tags.
- Folder children and ordering are calculated once per data revision. Client compact preferences have a separate queue and revision, preserving tag/search caches and existing DOM nodes.

## Local clip playback (Foundry v14)

Open a playlist sound’s configuration to set its trim boundaries, A–B loop,
fades and crossfades. The profile is saved on the sound. Foundry distributes
ordinary playlist changes and each listener renders the saved profile on their
own audio clock. Loading times can differ between clients. GM preview plays
locally and supports seeking and waveform zoom.

## Installation

### Via Foundry VTT
1. Open Module Settings → Install Module
2. Paste manifest URL: `https://github.com/salamander-git/audio-tagger/releases/latest/download/module.json`
3. Click Install

### Manual
1. Download `audio-tagger.zip` from [Releases](https://github.com/salamander-git/audio-tagger/releases)
2. Extract to `Data/modules/audio-tagger`
3. Restart Foundry

## Quick Start

### Creating Tags
1. Open Playlist Directory
2. Click **+ Create Tag** in the Audio Tagger palette
3. Set name, color, and optional emoji icon
4. Enable "Folder Mode" to create tag folders

### Assigning Tags
**Quick Method**: Use the Tag Wizard button (wand icon) to enter bulk assignment mode, then click + buttons next to each playlist/sound.

**Direct Method**: Tags appear below playlist/sound names — click × to remove.

Optionally enable **Clear search after adding a tag in Tag Wizard** in
Settings → Configure Settings → Audio Tagger. After selecting a tag from the
results, the search is cleared and focused for the next query. This is a
per-client setting, disabled by default. Removing a tag does not reset the
search. Assignments are still saved when leaving Tag Wizard.

### Smart Playlists
1. Open a playlist's configuration
2. In the Smart Playlist section, select desired tags
3. Choose inclusive (has all selected tags) or exclusive (has ONLY selected tags)
4. Click "Add Matching Sounds"

### Hotkey Playback
Click a tag to play a random matching sound. Use **Alt + click** to add its name
as a removable search chip. Chips search names and tags as text; they are not
exact assignment filters. Use the separate **Find tag…** field to filter the palette itself.

Hold a hotkey while clicking a tag to play matching sounds:
- **O** — Play first matching sound
- **L** — Play last matching sound  
- **K** — Play random matching sound

## Settings

| Setting                    | Description                        |
| -------------------------- | ---------------------------------- |
| Limit Header Height        | Compact 20px playlist headers      |
| Enable Notifications       | Toggle operation notifications     |
| Show Icons on Default Tags | Toggle emoji icons on default tags |
| Clear Search in Tag Wizard | Clear and focus search after adding a tag; off by default |
| Reset Tags                 | Restore default tag set            |
| Reset Color Presets        | Restore default color palette      |

## Public API

```javascript
const API = game.modules.get('audio-tagger').api;

// Tags
API.getTags()                    // Get all tags
API.getTag(uuid)                 // Get specific tag
API.createTag(data)              // Create tag
API.updateTag(uuid, updates)     // Update tag
API.deleteTag(uuid)              // Delete tag
API.openEditor(tag)              // Open tag editor

// Assignments
API.assignTag(doc, tagId)        // Assign tag to document
API.unassignTag(doc, tagId)      // Remove tag from document
API.getAssignedTags(doc)         // Get document's tags
API.getDocumentsWithTag(tagId)   // Find all items with tag

// Palette
API.getColorPresets()            // Get color presets
API.saveColorPresets(presets)    // Save presets
API.openPaletteEditor()          // Open palette editor

// Wizard
API.toggleWizard()               // Toggle wizard mode
API.isWizardActive()             // Check wizard status
```

## Compatibility

- Foundry VTT v13 and v14 support tagging and search. Clip editing and local clip rendering require v14.
- **Dependencies**: SortableJS 1.15.0 is bundled locally as an ES module, with its MIT license in `scripts/vendor/Sortable.LICENSE`. No CDN connection or global `Sortable` variable is required.
- **Browsers**: use a browser supported by your Foundry version. Earlier player checks used Chromium; current playback, codec and drag behavior still require verification on each other browser.

## Troubleshooting

**Tags not appearing?**
- Check module is enabled in world settings
- Refresh tags from the palette. Reset Tags permanently removes existing tags and assignments.

**Imported playlist tags missing?**
- Audio Tagger auto-recovers tags from snapshots
- Use Refresh button in palette to trigger recovery

## Development and verification

Foundry manages the playlist order and playing flags. Each client applies clip
settings locally. Tag selection retains exclusive playback across playlists.

Run the regression suite with Node.js 20 or newer:

```sh
npm ci
npm test
```

The suite uses the bundled Sortable library, jsdom and Foundry document/settings
test doubles. It checks lifecycle cleanup, partial and full directory renders,
multiple directory views, drag cancellation and write failures, folder
integrity, persisted sibling order, assignment updates, Wizard drafts and both
search-reset settings. It does not replace testing in a running Foundry world.
Development dependencies and `tests/` are not required by the installed module.

Version 1.7.0 uses native playlist commands and local clip rendering. The sound
flag `flags.audio-tagger.playbackClip` retains schema version 1. Buffered sounds
support A–B loops and smoothed seams. Streams support trim and fades. The local
preview can seek without writing to a playlist. Existing settings from previous
experiments are ignored. See [the audit](docs/code-audit-ru.md) for verification.

An opt-in integration harness is provided in `tests/live-foundry.js`. In a
disposable GM test world, temporarily deploy it as `qa-live.js` in the module
directory and execute `await (await import("/modules/audio-tagger/qa-live.js")).run()`
from a script macro. Close any active Wizard session first. The harness creates
temporary tags and a playlist, exercises the real Foundry document and directory
APIs, and removes its fixtures in `finally`. Inspect the `AT-QA REPORT` console
entry, including cleanup and unchanged-data checks. Remove the temporary script
and macro afterwards; this harness is not loaded by the module.

### Release packaging

From the repository root, run:

```powershell
powershell -NoProfile -File tools/Build-Release.ps1
```

The script packages the current working files into `dist/audio-tagger.zip` and
copies the manifest to `dist/module.json`. Upload both files as assets of the
GitHub release: these are the filenames used by Foundry's manifest URLs.
The ZIP contains only `module.json`, `scripts/`, `styles/`, `lang/`, `packs/`, `docs/`,
`LICENSE` and `README.md`. Tests, development tools and npm files remain in Git
but are excluded from this installer. Build output is ignored by Git.
The `.gitattributes` export rules also exclude development files from archives
created by `git archive`; they do not affect a full Git clone or a ZIP made
manually from the entire repository directory.

Before releasing, check these scenarios in Foundry v13 and v14:

- Drag tags within the root, within folders and between nested/empty folders;
  exit folders above/below them in a multi-row palette. Reload and verify order.
- Change each sort mode, create/edit/delete folders, cancel dragging with Escape,
  resize the sidebar, and trigger playlist updates while dragging.
- Use the sidebar and Playlist Directory popout together. Also check v14's
  detached-window mode, touch input and browser-specific drag behavior.
- Verify native playlist/sound dragging, playback, volume controls, folder
  expansion and search continue working, including alongside other modules.
- In Wizard, edit multiple tracks, collapse/reopen playlists, rerender the
  directory, close/reopen its popout, and then save. Check a failed save can be
  retried without losing drafts.
- Test `Ba → Battle` with search reset disabled and enabled, including a click
  before the search debounce expires. With reset enabled, focus must return to
  the empty input without immediately saving assignments.
- Import tagged playlists, rename/delete tags, and verify results from a second
  client. Check ordinary players cannot modify world tags.

Existing tag UUIDs and assignment flags are retained. Version 1.6.21 projects legacy hierarchy and aliases into independent placements, then saves them atomically on the next palette edit. No migration write happens just by opening the palette. The placement API exposes placement IDs separately from tag UUIDs. Folder sibling order is
stored explicitly when a layout is saved; older layouts retain their original
hierarchy order until then. Deleting a folder or turning it into a regular tag
promotes its children to the containing level without deleting their assignments.
Tag drags use Sortable's fallback mode so they do not generate Foundry document
drag payloads. Module refreshes update Audio Tagger's elements without replacing
the native directory or overriding its render/drop handlers.

## Support

- [GitHub Issues](https://github.com/salamander-git/audio-tagger/issues)
- License: GPL-3.0
- Author: Salamander

---

**Enjoy organizing your audio with Audio Tagger!** 🎵
