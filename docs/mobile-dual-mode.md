# Mobile/Desktop Dual-Mode Design

This document defines the target architecture for a dual-mode WebTmux frontend:

- `terminal` mode for desktop and full terminal compatibility
- `native` mode for mobile-first chat-style interaction

The short-term goal is to make phone usage comfortable without sacrificing the existing desktop terminal workflow.

## Product goals

### Desktop goal

Desktop users should keep the current terminal-oriented experience:

- full PTY forwarding
- xterm-based rendering
- tmux pane/window/session controls
- compatibility with complex terminal applications such as `vim`, `htop`, `less`, and `fzf`

### Mobile goal

Mobile users should get a native browser interaction model:

- DOM-based scrolling
- native text selection
- native copy/paste
- a message/composer layout that feels closer to chat than to a terminal
- no requirement to support full-screen TUI applications

The initial mobile scope is intentionally narrow:

- support an always-on chat-like coding workflow
- support reading output comfortably
- support sending text prompts/commands
- support switching panes/windows/sessions

## Why dual mode

The current frontend is still terminal-first even on small screens. It uses xterm.js as the main interaction surface, which means mobile interaction is constrained by terminal emulation semantics rather than browser-native touch behavior.

That is acceptable on desktop, but it is the wrong default on phones.

Instead of forcing one interaction model to serve both environments, WebTmux should explicitly support two modes:

- `terminal`: raw terminal transport and terminal rendering
- `native`: structured mobile UI optimized for reading and sending text

## Non-goals for the first mobile phase

The first native mode does **not** attempt to:

- emulate a full terminal
- support `vim`, `htop`, `less`, `fzf`, or alternate-screen applications
- preserve terminal cursor semantics
- provide pixel/character-grid fidelity

When the current pane requires full terminal behavior, the user should switch to `terminal` mode.

## Architecture

The architecture should be separated into four layers.

### 1. Session layer

Shared runtime state independent of view mode:

- current tmux session/window/pane layout
- active pane/window/session
- reconnect/auth state
- pane activity
- command sending hooks

This layer should not depend on xterm.js or on the native chat UI.

### 2. Transport layer

One WebSocket connection, multiple message families:

- `terminal/*` messages for raw PTY forwarding
- `layout/*` messages for tmux topology updates
- `native/*` messages for structured mobile state over time

Phase 1 does not require a backend protocol split yet. The current transport can remain in place while the frontend introduces separate rendering modes.

### 3. View-model layer

Frontend-facing state derived from transport/session data:

- `mode`
- `layout`
- `connection`
- `terminalState`
- `nativeState`

The key rule is that both views consume shared state, but render it differently.

### 4. UI layer

Two concrete views inside one app shell:

- `TerminalView`
- `NativeChatView`

The app shell owns:

- automatic mode selection
- explicit mode switching
- persistence of user preference
- layout header / global controls

## Mode selection rules

The default mode should be chosen using viewport and input heuristics:

- use `native` when the viewport is narrow or the device has a coarse pointer
- use `terminal` otherwise

Suggested heuristic:

- `window.matchMedia('(max-width: 768px)')`
- `window.matchMedia('(pointer: coarse)')`

The user must be able to override this via explicit UI buttons.

Once explicitly chosen, the choice should be persisted in `localStorage`.

Priority order:

1. explicit user choice from `localStorage`
2. auto-detected device class

## Terminal mode

Terminal mode keeps the existing implementation and remains the compatibility path.

Responsibilities:

- render xterm
- forward PTY input/output
- support resize
- support tmux layout updates
- preserve current desktop behavior

In short: terminal mode should remain the place where "real terminal work" happens.

## Native mobile mode

Native mode should stop treating the browser as a terminal.

Responsibilities:

- render output as selectable DOM text
- use browser-native scrolling
- use a textarea/composer for input
- send prompts/commands as whole UTF-8 text payloads
- show pane/window/session context in a touch-friendly layout

The mental model is:

- "conversation and output workspace"
- not "terminal emulator"

## Native mode data model

The long-term model should be structured rather than raw PTY bytes.

Target state:

- `messages[]`
- `status`
- `activePane`
- `paneTitle`
- `sessionName`
- `windowName`
- `activity`

However, phase 1 can start with a compatibility bridge:

- consume raw terminal output
- strip terminal control sequences as best effort
- append readable text blocks to a DOM transcript

That gives a usable mobile-first experience before the backend grows a dedicated native protocol.

## Phase plan

### Phase 1: frontend shell split

Add:

- shared app shell
- auto mode detection
- explicit switcher
- persistent user preference
- native chat-style DOM view backed by the current transport

Do not change backend protocol yet.

### Phase 2: shared state cleanup

Refactor the frontend into clear modules:

- shell/controller
- terminal view
- native view
- shared layout store
- shared transport store

### Phase 3: backend-native protocol

Introduce explicit backend support for `native/*` messages:

- structured output chunks
- native-mode status updates
- command lifecycle metadata

### Phase 4: richer native UX

Add:

- better transcript chunking
- pane activity badges
- unread markers
- quick pane/session switching
- message grouping for coding agents and shells

## Backend evolution

The backend should eventually expose native-mode semantics without forcing xterm.js into the data path.

Desired future additions:

- structured output aggregation per pane
- a `native` session adapter
- a way to detect unsupported TUI-style programs and recommend terminal mode

Important constraint:

`webtty/` should remain the terminal transport implementation, not become the long-term home for native mobile semantics.

## Frontend implementation guidance

The frontend should evolve toward this structure:

- `AppShell`
- `ModeStore`
- `ConnectionStore`
- `LayoutStore`
- `TerminalView`
- `NativeChatView`
- `ModeSwitcher`

Phase 1 may still implement this in a single file if necessary, but the responsibilities should already be separated internally.

## Fallback behavior

If native mode encounters output that is obviously terminal-specific or unreadable:

- keep displaying whatever readable text can be extracted
- expose a visible switch to `terminal` mode

The guiding rule is:

- mobile should prefer usability over completeness
- desktop should prefer completeness over simplification

## Success criteria

The design is successful when:

- a phone opens directly into a usable chat-style interface
- users can select and copy output with the browser's native behavior
- users can still switch to the terminal when needed
- desktop users still get full terminal behavior with minimal regression
