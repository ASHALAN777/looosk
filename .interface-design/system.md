# Precision Studio Design System — Veylo CRM

## 1. Design Philosophy
Precision Studio is a high-density, engineering-grade design language built for B2B revenue and sales workspaces. It prioritizes information density, typography, concentric visual hierarchy, and tactile feedback over generic software aesthetic ("AI slop").

---

## 2. Color Palette & Semantic Tokens

### Canvas & Surfaces
- **Canvas / Background**: `#F8FAFC` — Crisp, cool off-white for full workspace backgrounds.
- **Surface / Card**: `#FFFFFF` — Primary container surface for cards, tables, and drawers.
- **Subtle Surface**: `#F4F7FA` — Secondary panels, table headers, and nested cards.
- **Input Background**: `#F1F5F9` (or `#FFFFFF` on subtle cards) — Distinct fill for interactive form fields.

### Brand & Interactive Colors
- **Obsidian Dark**: `#0B1120` — High-contrast primary CTAs, dark accents, and backdrop scrims (`#0B1120/45` for drawers, `#0B1120/60` for modals).
- **Cobalt Blue**: `#2563EB` (Hover: `#1D4ED8`) — Primary action buttons, active navigation markers, and focus rings.
- **Success / Won**: `#059669` — Positive revenue metrics, closed deals, verified status.
- **Danger / Lost**: `#DC2626` — Overdue tasks, lost deals, destructive actions.
- **Warning / Pending**: `#D97706` — Pending sync, trial expiration warnings.

### Text Hierarchy
- **Primary Text**: `#0F172A` (Slate 900) — Headings, titles, high-contrast labels.
- **Secondary Text**: `#64748B` (Slate 500) — Descriptions, table metadata, secondary labels.
- **Muted Text**: `#94A3B8` (Slate 400) — Placeholders, shortcut hints, timestamps.

### Precision Borders
- **Card Border**: `rgba(15, 23, 42, 0.08)`
- **Input & Button Border**: `rgba(15, 23, 42, 0.12)`
- **Subtle Divider**: `rgba(15, 23, 42, 0.06)`

---

## 3. Concentric Radii Hierarchy
To avoid visual tension, border radii strictly decrease inwards:
1. **Modals & Dialogs**: `rounded-2xl` (16px)
2. **Cards & Containers**: `rounded-xl` (12px)
3. **Inputs, Dropdowns & Action Buttons**: `rounded-lg` (8px)
4. **Segmented Control Parent**: `rounded-lg` (8px)
5. **Segmented Control Child Pills**: `rounded-[6px]` (6px)

---

## 4. Anti-Slop Rules & Discipline

### A. Zero Pill Discipline
- **Rule**: Static status badges, stage markers, tags, and chips must NEVER use `rounded-full` capsules with chunky background fills.
- **Replacement**: Use unboxed colored text with a `·` middot prefix (e.g. `<span className="text-[#059669] font-medium">· Won</span>`), or subtle `rounded-md` tags with 1px border.
- **Exception**: Interactive avatar circles or notification count indicators only.

### B. No Thick Decorative Left Stripes
- **Rule**: Remove decorative `border-l-2` or `border-l-4` color stripes on cards, list items, or tables.
- **Replacement**: Use clean, uniform 1px perimeter borders with colored indicators inside the typography or status column.

### C. No Loose Shadows
- **Rule**: Avoid generic drop shadows (`shadow-xs`, `shadow-sm`) that muddy contrast.
- **Replacement**: Use sharp 1px borders (`rgba(15,23,42,0.08)`) and high-contrast surface distinctions.

### D. Tactile Interactive Feedback
- **Rule**: All interactive buttons, tabs, and action icons must include `.studio-press` (`active:scale-[0.98] transition-transform`).

---

## 5. CSS Utility Classes (`src/index.css`)
- `.studio-card`: Background `#FFFFFF`, border `rgba(15,23,42,0.08)`, `rounded-xl`.
- `.studio-card-subtle`: Background `#F4F7FA`, border `rgba(15,23,42,0.06)`, `rounded-xl`.
- `.studio-modal`: Background `#FFFFFF`, border `rgba(15,23,42,0.08)`, `rounded-2xl`, crisp backdrop scrim.
- `.studio-input`: Background `#FFFFFF`, border `rgba(15,23,42,0.12)`, `rounded-lg`, focus ring `#2563EB/20`.
- `.studio-segmented`: Background `#F1F5F9`, border `rgba(15,23,42,0.06)`, `rounded-lg`, child pills `rounded-[6px]`.
- `.studio-press`: `active:scale-[0.98] transition-transform cursor-pointer`.
- `.studio-animate-in`: Crisp 150ms opacity & slight scale entrance animation.
