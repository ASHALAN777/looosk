---
name: "Veylo CRM — Dark Mode Design System"
description: "Dark Mode Precision Studio specification for Veylo CRM and Master Admin Console: deep obsidian canvas (#090D16), elevated slate surfaces (#0F1623), 1px hairline borders (#1E293B), and Cobalt (#3B82F6) primary accents."
---

## Overview

This is the **Dark Mode** specification for Veylo CRM and the Master Console Admin Panel, built on the same **Precision Studio** aesthetic inspired by Linear, Stripe, and Raycast. Every surface prioritizes instant rendering speed and crisp visual clarity: zero heavy GPU effects (no `backdrop-blur`, no heavy drop shadows, no complex gradients), relying instead on flat, high-contrast dark surfaces separated by `1px` hairline borders (`#1E293B`).

Typography pairs **Plus Jakarta Sans** (tight `-0.02em` tracking) for headings, **DM Sans** for UI controls and body copy, and **JetBrains Mono** (`tabular-nums`) for all currency figures (`$`, `₹`), seat counts, and timestamps.

## Colors

Dark Mode uses deep obsidian neutrals (`#090D16` canvas, `#0F1623` elevated cards, `#161F30` hover/nested surface, `#1E293B` hairline borders) paired with Cobalt (`#3B82F6` primary, `#172554` container, `#93C5FD` on-container) and semantic status pills for Emerald (`#10B981` / `#064E3B`), Amber (`#FCD34D` / `#451A03`), and Rose (`#FB7185` / `#4C0519`).

```yaml
colors:
  emerald: "#059669"
  emerald-soft: "#ECFDF5"
  emerald-dark-soft: "#064E3B"
  amber: "#D97706"
  amber-soft: "#FFFBEB"
  amber-text: "#B45309"
  amber-dark-soft: "#451A03"
  amber-dark-text: "#FCD34D"
  rose: "#E11D48"
  rose-soft: "#FFF1F2"
  rose-dark-soft: "#4C0519"
  dark:
    primary: "#3B82F6"
    on-primary: "#090D16"
    primary-container: "#172554"
    on-primary-container: "#93C5FD"
    secondary: "#10B981"
    on-secondary: "#090D16"
    secondary-container: "#064E3B"
    on-secondary-container: "#6EE7B7"
    error: "#FB7185"
    on-error: "#090D16"
    error-container: "#4C0519"
    on-error-container: "#FDA4AF"
    background: "#090D16"
    on-background: "#F8FAFC"
    surface: "#090D16"
    surface-container-lowest: "#0F1623"
    surface-container-low: "#161F30"
    surface-container: "#1E293B"
    on-surface: "#F8FAFC"
    on-surface-variant: "#94A3B8"
    outline: "#64748B"
    outline-variant: "#1E293B"
  light:
    primary: "#2563EB"
    on-primary: "#FFFFFF"
    primary-container: "#EFF6FF"
    on-primary-container: "#1D4ED8"
    secondary: "#059669"
    on-secondary: "#1C1C1C"
    secondary-container: "#ECFDF5"
    on-secondary-container: "#047857"
    error: "#E11D48"
    on-error: "#FFFFFF"
    error-container: "#FFF1F2"
    on-error-container: "#BE123C"
    background: "#F8FAFC"
    on-background: "#0F172A"
    surface: "#F8FAFC"
    surface-container-lowest: "#FFFFFF"
    surface-container-low: "#F1F5F9"
    surface-container: "#E2E8F0"
    on-surface: "#0F172A"
    on-surface-variant: "#475569"
    outline: "#64748B"
    outline-variant: "#E2E8F0"
```

## Typography

**Plus Jakarta Sans** anchors headings with tight `-0.02em` tracking; **DM Sans** handles navigation, controls, and body copy; **JetBrains Mono** renders all numeric metrics, currency values (`$`, `₹`), seat counts, and timestamps with `tabular-nums`.

```yaml
typography:
  display-lg:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 36px
    fontWeight: 700
    lineHeight: 42px
    letterSpacing: -0.02em
  display-lg-mobile:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 28px
    fontWeight: 700
    lineHeight: 34px
    letterSpacing: -0.02em
  headline-lg:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 22px
    fontWeight: 700
    lineHeight: 28px
    letterSpacing: -0.02em
  headline-md:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 18px
    fontWeight: 600
    lineHeight: 24px
    letterSpacing: -0.02em
  title-md:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 15px
    fontWeight: 600
    lineHeight: 20px
    letterSpacing: -0.02em
  body-lg:
    fontFamily: "DM Sans"
    fontSize: 15px
    fontWeight: 400
    lineHeight: 22px
    letterSpacing: 0px
  body-md:
    fontFamily: "DM Sans"
    fontSize: 13px
    fontWeight: 400
    lineHeight: 20px
    letterSpacing: 0px
  body-sm:
    fontFamily: "DM Sans"
    fontSize: 12px
    fontWeight: 400
    lineHeight: 16px
    letterSpacing: 0px
  label-lg:
    fontFamily: "DM Sans"
    fontSize: 13px
    fontWeight: 500
    lineHeight: 18px
    letterSpacing: 0px
  label-md:
    fontFamily: "DM Sans"
    fontSize: 12px
    fontWeight: 500
    lineHeight: 16px
    letterSpacing: 0px
  label-sm:
    fontFamily: "DM Sans"
    fontSize: 12px
    fontWeight: 500
    lineHeight: 14px
    letterSpacing: 0.02em
  mono-md:
    fontFamily: "JetBrains Mono"
    fontSize: 13px
    fontWeight: 500
    lineHeight: 18px
    letterSpacing: 0px
  mono-sm:
    fontFamily: "JetBrains Mono"
    fontSize: 12px
    fontWeight: 400
    lineHeight: 16px
    letterSpacing: 0px
```

## Layout & Spacing

A slim fixed `220px` left sidebar (`64px` icon rail on tablet, bottom tab bar on mobile) pairs with a crisp `16px`-gutter main workspace (`24px` outer padding on desktop). Cards never nest inside other cards—each KPI, chart, table, and billing tier sits cleanly at one elevation level separated by `1px` hairline borders.

```yaml
spacing:
  gutter-xs: 4px
  gutter-sm: 8px
  gutter-md: 16px
  gutter-lg: 24px
  gutter-xl: 32px
  section: 32px
  page-margin: 24px
```

## Elevation & Depth

Zero heavy GPU effects: no `backdrop-blur`, no heavy drop shadows, no complex gradients. Depth in Dark Mode is communicated strictly through flat, high-contrast surface steps (`#090D16` background -> `#0F1623` card -> `#161F30` hover/input surface) and `1px` `#1E293B` hairline borders.

## Shapes

Crisp `8px` (`rounded`) cards and panels, `6px` (`rounded-sm`) buttons, inputs, and sidebar items, and `9999px` (`rounded-full`) status pills.

```yaml
rounded:
  sm: 6px
  DEFAULT: 8px
  md: 10px
  lg: 12px
  full: 9999px
```

## Motion & Micro-interaction

Instant, restrained `100ms` transitions on hover and tab switches (`transform`, `opacity`, and `color` only).

```yaml
motion:
  state-change:
    duration: 100ms
    delay: 0ms
    timingFunction: ease-out
  surface-enter:
    duration: 180ms
    delay: 0ms
    timingFunction: cubic-bezier(0.2, 0, 0, 1)
  surface-exit:
    duration: 120ms
    delay: 0ms
    timingFunction: cubic-bezier(0.3, 0, 1, 1)
```

## Voice & Content Strategy

- **Tone**: Crisp, technical, zero-fluff B2B SaaS copy.
- **Formatting**: All currency (`$`, `₹`), seat counts, percentages, and timestamps use `JetBrains Mono` with `tabular-nums` and middot (`·`) separators (`$142,800 · 14 active deals`).
- **Actions**: Concise verb-first labels (`Activate Now`, `Refund`, `Copy Template`, `Open in Gmail`).

## Components

- [button](components/button.html)
- [card](components/card.html)
- [table](components/table.html)
- [badge](components/badge.html)
- [input-field](components/input-field.html)
- [navigation](components/navigation.html)
- [kanban-card](components/kanban-card.html)
