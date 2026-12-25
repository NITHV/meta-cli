---
name: "Tando"
description: A calm, precise working window for running several coding-agent sessions, where the terminal is the work.
colors:
  ground: "#151417"
  surface: "#1B1A1E"
  raised: "#242328"
  sidebar-mica: "rgba(30, 29, 33, .74)"
  terminal: "#111013"
  hairline: "#2A292E"
  hairline-strong: "#3A3940"
  hover: "rgba(255, 255, 255, .05)"
  selected: "rgba(255, 255, 255, .08)"
  text: "#F2F1F3"
  text-secondary: "#B2B0B7"
  muted: "#A3A1A8"
  faint: "#9896A0"
  accent: "#4E8EF7"
  accent-fill: "#2F6FE4"
  accent-ink: "#FFFFFF"
  accent-wash: "#1E2A40"
  working: "#4E8EF7"
  needs-you: "#FF6363"
  needs-you-wash: "#3A1D1F"
  needs-you-text: "#FF8080"
  status-ink: "#131215"
  done: "#3FBF6F"
  idle: "#5C5A61"
  error: "#FF6B60"
  light-ground: "#FFFFFF"
  light-surface: "#F7F6F8"
  light-sidebar: "rgba(239, 237, 241, .94)"
  light-hairline: "#E6E4E8"
  light-text: "#1D1C20"
  light-accent: "#2F6FE4"
  light-needs-you: "#B8262B"
  light-done: "#187A3E"
typography:
  display:
    fontFamily: "Inter Variable, Segoe UI Variable Text, Segoe UI, system-ui, sans-serif"
    fontSize: "26px"
    fontWeight: 600
    lineHeight: 1.25
  headline:
    fontFamily: "Inter Variable, Segoe UI Variable Text, Segoe UI, system-ui, sans-serif"
    fontSize: "17px"
    fontWeight: 600
    lineHeight: 1.25
  title:
    fontFamily: "Inter Variable, Segoe UI Variable Text, Segoe UI, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 600
    lineHeight: 1.45
  body:
    fontFamily: "Inter Variable, Segoe UI Variable Text, Segoe UI, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.45
  reading:
    fontFamily: "Inter Variable, Segoe UI Variable Text, Segoe UI, system-ui, sans-serif"
    fontSize: "15px"
    fontWeight: 400
    lineHeight: 1.65
  label:
    fontFamily: "Inter Variable, Segoe UI Variable Text, Segoe UI, system-ui, sans-serif"
    fontSize: "11.5px"
    fontWeight: 600
    lineHeight: 1.45
  keycap:
    fontFamily: "Inter Variable, Segoe UI Variable Text, Segoe UI, system-ui, sans-serif"
    fontSize: "11px"
    fontWeight: 500
  mono:
    fontFamily: "JetBrains Mono Variable, Cascadia Mono, Consolas, monospace"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.6
rounded:
  xs: "4px"
  keycap: "5px"
  sm: "6px"
  md: "7px"
  lg: "8px"
  xl: "10px"
  palette: "14px"
  pill: "999px"
spacing:
  xxs: "2px"
  xs: "4px"
  sm: "6px"
  md: "8px"
  lg: "12px"
  xl: "16px"
  xxl: "24px"
components:
  button-primary:
    backgroundColor: "{colors.accent-fill}"
    textColor: "{colors.accent-ink}"
    rounded: "{rounded.md}"
    padding: "0 12px"
    height: "30px"
  button-ghost:
    backgroundColor: "{colors.raised}"
    textColor: "{colors.text}"
    rounded: "{rounded.md}"
    padding: "4px 10px"
  button-ghost-hover:
    backgroundColor: "{colors.selected}"
  toolbar-button:
    textColor: "{colors.text-secondary}"
    rounded: "{rounded.md}"
    size: "30px"
  toolbar-button-on:
    backgroundColor: "{colors.selected}"
    textColor: "{colors.text}"
  keycap:
    backgroundColor: "{colors.raised}"
    textColor: "{colors.text-secondary}"
    typography: "{typography.keycap}"
    rounded: "{rounded.keycap}"
    height: "20px"
    padding: "0 5px"
  search-pill:
    backgroundColor: "{colors.raised}"
    textColor: "{colors.faint}"
    rounded: "{rounded.lg}"
    height: "30px"
    padding: "0 6px 0 10px"
  session-row:
    textColor: "{colors.text}"
    rounded: "{rounded.md}"
    height: "38px"
    padding: "0 8px"
  session-row-selected:
    backgroundColor: "{colors.selected}"
  status-tile-needs:
    backgroundColor: "{colors.needs-you}"
    textColor: "{colors.status-ink}"
    rounded: "{rounded.sm}"
    size: "22px"
  status-tile-working:
    backgroundColor: "{colors.working}"
    textColor: "{colors.status-ink}"
    rounded: "{rounded.sm}"
    size: "22px"
  status-tile-done:
    backgroundColor: "{colors.done}"
    textColor: "{colors.status-ink}"
    rounded: "{rounded.sm}"
    size: "22px"
  chip:
    textColor: "{colors.text-secondary}"
    rounded: "{rounded.sm}"
    height: "22px"
    padding: "0 8px"
  info-row:
    textColor: "{colors.text-secondary}"
    height: "32px"
  action-footer:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text-secondary}"
    height: "40px"
    padding: "0 8px 0 14px"
  action-primary:
    backgroundColor: "{colors.selected}"
    textColor: "{colors.text}"
    rounded: "{rounded.md}"
    height: "28px"
    padding: "0 6px 0 10px"
  input:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.text}"
    rounded: "{rounded.lg}"
    padding: "8px 10px"
  palette:
    backgroundColor: "{colors.raised}"
    rounded: "{rounded.palette}"
    width: "640px"
---

# Design System: Tando

<!-- impeccable:design-map -->
Name: Tando
Colors: primary: accent #4E8EF7; neutral: ground #151417; status: needs-you #FF6363; neutral: surface #1B1A1E; neutral: raised #242328; neutral: sidebar-mica rgba(30, 29, 33, .74) (+9 more in the sidecar)
Fonts: Inter Variable (display, headline, title, body, reading, label, keycap); JetBrains Mono Variable (mono)
Type sizes: display 26px, headline 17px, title 13px, body 13px, reading 15px, label 11.5px, keycap 11px, mono 13px
Spacing: xxs 2px, xs 4px, sm 6px, md 8px, lg 12px, xl 16px, xxl 24px
Radius: xs 4px, keycap 5px, sm 6px, md 7px, lg 8px, xl 10px, palette 14px, pill 999px
North Star: "The Quiet Frame"
Rules:
- The Needs-You Rule. Red-coral means "this session needs you" and nothing else.
- The One Blue Rule. Blue is selection, focus and the primary action.
- The Same Meaning Rule. Status colors keep their meaning in every theme; only their values shift for contrast.
- The Sentence-Case Label Rule. Section and group labels are sentence case at 11.5px semibold in Faint.
- The Tabular Numbers Rule. Token counts, meter values and timings use `font-variant-numeric: tabular-nums`.
- The Float-Only Rule. A shadow means the element floats above the terminal.
- The One Glass Rule. Backdrop blur exists only on the command palette (24px blur) and its sibling context menus (20px).
Elevation:
- Pop: 0 1px 0 rgba(255,255,255,.05) inset, 0 18px 48px -12px rgba(0,0,0,.65)
- Segment lift: 0 1px 1px rgba(0,0,0,.25)
Don't:
- Don't use red-coral for anything but a session that needs you.
- Don't add a second accent color; blue does all interactive work.
- Don't use backdrop blur or glass on docked chrome; it belongs to the palette and menus only.
- Don't put a shadow on anything that does not float.
- Don't turn the frame into a VS Code clone, a Claude/Anthropic-borrowed look, a themed or metaphor-driven world, or anything flashy or gamey.
- Don't recolour the mark with coral or add a gradient: coral belongs to needs-you only.
Do:
- Do keep the terminal the largest region at every width; fold the inspector at 1280px and the sidebar at 900px before the terminal drops under 80 columns.
- Do show status as a filled rounded tile in the status color, with a glyph, never color alone.
- Do put a keycap beside every action that has a shortcut.
- Do separate regions with a 1px hairline and a tonal step, not with shadows or boxes.
- (+2 more)
Components (20): Buttons, Keycaps, Status Tiles, Chips, Information Inspector, Action Footer (signature), Review Bar, Settings, Toast, Command Palette, Primary Button, Ghost Button, Search Pill, Segmented Control, Session Row, Request Card, Information Row, Action Footer, Chip, Text Field
Map: app/renderer/mark.svg
Map: .impeccable/design.json
Full: .impeccable/design-full.md (read a section when you need its detail)
