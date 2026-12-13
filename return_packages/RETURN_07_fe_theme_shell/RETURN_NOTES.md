# RETURN NOTES — Agent 07 · Theme, UI Primitives & /agents Page Shell

## 1. Summary of what I built
- "Argus Control Room" design system: `:root` tokens (`--argus-*`), Tailwind `argus.*` colours, all 11 `argus-anim-*` classes + keyframes, `argus-panel / argus-grid-bg / argus-scroll / argus-glow-*` utilities, full `prefers-reduced-motion` static fallbacks.
- `Agents` entry (lucide `Bot`) in `TopNav` (same active logic as the others); nav got `max-w-full overflow-x-auto` so five items never overflow on mobile.
- `layout.tsx`: body uses `bg-argus-bg`; body font = system stack (set in `globals.css`).
- UI primitives in `components/agents/ui/` (`ThoughtBubble, StatusPill, GlowPanel, SectionHeader, LiveDot` + `index.ts`).
- `/agents` page (`page.tsx`, `layout.tsx` with metadata, `loading.tsx`): sticky sub-header (LiveDot, camera chips, `#arena`/`#flow` anchors), Section 1 grid 62/38 at ≥1280 px (pool column sticky) and stacked below, Section 2 stacked (graph + trace), disconnected banner "Waiting for ARGUS backend on :8000…".

## 2. Files
### New
- `dashboard/src/app/agents/{page,layout,loading}.tsx`
- `dashboard/src/components/agents/ui/{ThoughtBubble,StatusPill,GlowPanel,SectionHeader,LiveDot}.tsx`, `ui/index.ts`
### Modified
- `dashboard/src/app/globals.css`, `dashboard/tailwind.config.ts`, `dashboard/src/components/TopNav.tsx`, `dashboard/src/app/layout.tsx`

## 3. How to test / verify
- `cd dashboard && npm ci && npx tsc --noEmit && npm run build` → 0 errors (with stubs); `/agents` is a static route (2.84 kB).
- `next start`: `/`, `/events`, `/investigate`, `/system`, `/agents` all return HTTP 200; `/agents` SSR HTML contains the nav entry and the "Waiting for ARGUS backend on :8000…" banner.
- Built CSS inspected: all 11 `argus-anim-*` classes + keyframes, utilities, `--argus-*` vars and `prefers-reduced-motion` block present; existing `crit-flash` untouched.
- **Not done:** no browser/screenshots available in my sandbox and no backend (`MOCK=1`) was run → verified with SSR/fixtures-free stubs only. Regression review for existing pages was by class audit: nothing renamed/removed; only visible change is body background `#020617` → `#0B1020` (intended: "inherit new background").

## 4. Contract adherence
- Deviations from CONTRACT: none.
- CONTRACT_FEEDBACK:
  - `argus-anim-thinking-dots`: contract doesn't say how it is applied. Implemented as a container with 3 child `<span>`s (an empty element falls back to a text `. .. ...`).
  - `argus-anim-pulse-packet`: translate between CSS vars `--argus-pkt-x0/y0/x1/y1` (px, user units), duration `--argus-pkt-dur`, colour `--argus-pkt-color`; with `animateMotion` leave vars unset and it only fades/glows.
  - `argus-anim-flow-dash`: sets `stroke-dasharray: 6 8`; override together with `--argus-dash-period` (= dash+gap, default 14) if you change the dasharray.
  - `argus-anim-slot-glow` uses `::before` (colour via `--argus-glow`), `argus-anim-load-scan` uses `::after` and sets `position:relative; overflow:hidden` (Tailwind `absolute` etc. still override, classes live in `@layer components`). `argus-anim-spawn` colour via `--argus-spawn-color`; `argus-anim-stamp-in` rotation via `--argus-stamp-rot`.
  - Under reduced motion `argus-anim-evict` ends in its final state (invisible) immediately — consumers must not rely on `animationend` to unmount; use a timer / PoolView truth.
  - FlowTrace/LiveWorkflowGraph heights: page passes `className="h-[320px]"` / `"min-h-[460px]"`; their roots should honour `className` and scroll internally.
  - Bubble tail can be pointed at a head with `--argus-bubble-tail-x` (e.g. `style={{"--argus-bubble-tail-x":"62%"} as React.CSSProperties}`).

### ThoughtBubble usage
```tsx
import { ThoughtBubble } from "@/components/agents/ui";
<ThoughtBubble text={view.stage1Thinking} kind="vlm" streaming={view.pipelineStage === "stage1_routing"} />
<ThoughtBubble text="Pistol 0.82 · 41 ms" kind="infer" maxChars={80} />
```
Renders nothing when `text` is empty and not streaming. Text is real DOM text, clamped to 3 lines / `maxChars` (default 140), full text in `title` and in a hover/focus popover (bubble becomes focusable only when there is more to show). `role="status" aria-live="polite"` only when `kind !== "idle"`. Max width 260 px. The `FX_ASSETS.thoughtBubble` image is a 12 %-opacity decorative backdrop and is dropped on load error.

## 5. REQUESTED_CHANGES_FOR_OTHERS
- none.

## 6. Stubs I used locally (listed in workspace/.stubs_not_returned)
`lib/types.ts` (contract types appended), `lib/avatars.ts`, `hooks/index.ts`, `components/agents/AvatarImage.tsx`, `arena/AgentArena.tsx`, `pool/AgentPoolVisualizer.tsx`, `workflow/LiveWorkflowGraph.tsx`, `workflow/FlowTrace.tsx`.

## 7. Known gaps / follow-ups / risks
- No visual/screenshot or live-backend verification (see §3).
- Sticky offsets are measured at runtime from the first `<header>` (TopNav) via `ResizeObserver`; if the integrator adds another `<header>` before TopNav, adjust the selector in `agents/page.tsx`.
- `ThoughtBubble` popover is positioned above the bubble and can be clipped by an ancestor with `overflow:hidden` (e.g. arena lanes).
