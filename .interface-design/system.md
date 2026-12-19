# VEYLO CRM — SYSTEM DESIGN INSTRUCTIONS

**Design Language:** Precision Studio  
**Scope:** UI, UX, Visual Design, Components, Layouts, Themes and Responsive Behaviour.

---

# 1. DESIGN PHILOSOPHY

Precision Studio is a high-density, engineering-grade design language designed for B2B revenue and sales workspaces.

Its visual identity prioritizes:

- Information density.
- Clear visual hierarchy.
- Precise typography.
- Structured layouts.
- Consistent spacing.
- Subtle surface differentiation.
- Tactile interaction feedback.
- Professional, restrained visual design.

The interface should feel inspired by products such as Linear, Stripe and Raycast without copying their layouts.

Avoid generic SaaS templates, unnecessary decoration, excessive whitespace and generic AI-generated design aesthetics.

Every visual element must have a purpose.

## Core Principles

1. Clarity over decoration.
2. Information density without visual clutter.
3. Consistency across all modules.
4. Strong typography and readable data.
5. Predictable interaction patterns.
6. Minimal visual noise.
7. Responsive behaviour without sacrificing usability.
8. Consistent light and dark themes.

---

# 2. COLOR SYSTEM

## 2.1 Light Theme

### Canvas and Surfaces

| Token | Value | Usage |
|---|---|---|
| Canvas | `#F8FAFC` | Main workspace background |
| Surface | `#FFFFFF` | Cards, tables, drawers |
| Subtle Surface | `#F4F7FA` | Nested panels, table headers |
| Input Background | `#F1F5F9` | Interactive form fields |

### Brand and Interactive Colors

| Token | Value | Usage |
|---|---|---|
| Obsidian Dark | `#0B1120` | Dark CTAs and overlays |
| Cobalt Blue | `#2563EB` | Primary actions and active states |
| Cobalt Hover | `#1D4ED8` | Primary hover state |
| Success | `#059669` | Won, success, verified |
| Danger | `#DC2626` | Lost, overdue, destructive |
| Warning | `#D97706` | Pending and warnings |

### Text Hierarchy

| Token | Value |
|---|---|
| Primary Text | `#0F172A` |
| Secondary Text | `#64748B` |
| Muted Text | `#94A3B8` |

### Borders

- Card border: `rgba(15, 23, 42, 0.08)`
- Input/button border: `rgba(15, 23, 42, 0.12)`
- Subtle divider: `rgba(15, 23, 42, 0.06)`

These light-theme values are authoritative and must not be casually replaced.

## 2.2 Dark Theme

Inspect the existing dark-theme implementation and actual dark HTML design references before defining or modifying dark-theme tokens.

Maintain semantic consistency with the light theme.

Dark theme must define equivalent tokens for:

- Canvas.
- Surface.
- Subtle surface.
- Input background.
- Primary text.
- Secondary text.
- Muted text.
- Brand.
- Success.
- Danger.
- Warning.
- Borders.
- Focus states.

Do not blindly reuse an older palette or invent arbitrary colours.

Both themes must retain the same component hierarchy, spacing, radii and interaction behaviour.

---

# 3. TYPOGRAPHY

Typography must support dense business information without becoming difficult to read.

Use the existing project font setup where available.

Preferred typography:

- Headings: Plus Jakarta Sans.
- Body and interface: DM Sans.
- Numerical metrics: JetBrains Mono.

## Typography Hierarchy

| Style | Size / Line Height | Weight |
|---|---|---|
| Display Large | 36 / 42px | 700 |
| Headline Large | 22 / 28px | 700 |
| Headline Medium | 18 / 24px | 600 |
| Title Medium | 15 / 20px | 600 |
| Body Large | 15 / 22px | 400 |
| Body Medium | 13 / 20px | 400 |
| Body Small | 12 / 16px | 400 |
| Label Large | 13 / 18px | 500 |
| Label Medium | 12 / 16px | 500 |
| Label Small | 12 / 14px | 500 |

### Typography Rules

- Use `-0.02em` letter spacing for headings.
- Use JetBrains Mono for currency, seat counts, percentages, timestamps and numerical metrics.
- Enable tabular numerals for aligned numerical data.
- Maintain consistent heading hierarchy.
- Avoid excessive font weights.
- Do not use oversized headings on ordinary CRM screens.
- Use restrained secondary text for descriptions and metadata.

---

# 4. CONCENTRIC RADII HIERARCHY

Border radii must decrease inwards.

| Element | Radius |
|---|---:|
| Modals and dialogs | 16px |
| Cards and containers | 12px |
| Inputs and dropdowns | 8px |
| Action buttons | 8px |
| Segmented control parent | 8px |
| Segmented child pills | 6px |

Do not randomly mix rounded-full, rounded-3xl and other radius styles.

Exception: interactive avatar circles and notification indicators.

---

# 5. ANTI-SLOP DESIGN RULES

These rules apply globally.

## 5.1 Zero Pill Discipline

Static status badges, stages, tags and chips must never use chunky rounded-full capsules with heavy backgrounds.

Prefer:

- Coloured status text with a middot prefix.
- Subtle bordered tags.
- Restrained semantic backgrounds where necessary.

Example:

`· Won`

Interactive avatars and notification indicators are exceptions.

## 5.2 No Decorative Left Stripes

Avoid decorative:

- `border-l-2`
- `border-l-4`

Use clean perimeter borders and meaningful indicators within the content.

## 5.3 No Loose Shadows

Avoid generic decorative shadows such as:

- `shadow-xs`
- `shadow-sm`
- `shadow-xl`
- `shadow-2xl`

Prefer:

- Crisp 1px borders.
- Clear surface contrast.
- Controlled overlays where necessary.

## 5.4 No Unnecessary Gradients

Avoid decorative gradients, glowing backgrounds, excessive blur and unnecessary glassmorphism.

## 5.5 No Excessive Animation

Animations must communicate state changes or provide tactile feedback.

Do not animate everything.

---

# 6. SPACING AND LAYOUT

Use a consistent spacing system throughout the application.

Preferred layout specifications:

| Element | Size |
|---|---:|
| Desktop sidebar | 220px |
| Collapsed sidebar | 64px |
| Main page gutter | 16px |
| Page margin | 24px |
| Section spacing | 32px |

Maintain consistent alignment between:

- Page titles.
- Action buttons.
- Cards.
- Tables.
- Filters.
- Forms.
- Drawers.

Avoid arbitrary spacing values unless required by a specific layout.

## Information Density

Veylo is a business application.

Do not waste screen space with oversized cards, excessive padding or unnecessarily tall sections.

Use compact, readable layouts that allow users to see meaningful business information without excessive scrolling.

However, density must never compromise readability or touch accessibility.

---

# 7. SHARED COMPONENT DESIGN

All modules must use consistent shared components.

## 7.1 Buttons

Define consistent:

- Primary buttons.
- Secondary buttons.
- Tertiary actions.
- Destructive actions.
- Icon buttons.
- Disabled states.
- Loading states.

Primary actions should be visually distinguishable.

Avoid multiple competing primary buttons within the same section.

## 7.2 Cards

Cards should use:

- Consistent surface backgrounds.
- Consistent borders.
- 12px radius.
- Predictable padding.
- Clear content hierarchy.

Avoid decorative card stripes and unnecessary shadows.

## 7.3 Inputs

Inputs must have:

- Consistent 8px radius.
- Clear borders.
- Visible focus states.
- Proper labels.
- Helpful validation messages.
- Disabled and error states.

## 7.4 Tables

Tables are important throughout Veylo CRM.

Use:

- Clear column hierarchy.
- Compact row heights.
- Readable numerical alignment.
- Consistent header styling.
- Subtle row dividers.
- Predictable hover states.
- Clear sorting indicators.
- Responsive overflow handling.

Do not turn every table into a collection of cards on desktop.

## 7.5 Navigation

Navigation must provide:

- Clear active states.
- Consistent icon sizing.
- Consistent label alignment.
- Predictable hover states.
- Accessible collapsed navigation.
- Clear mobile navigation.

Avoid unnecessary nested menus.

## 7.6 Kanban Cards

Kanban cards should display useful deal information without unnecessary decoration.

Prioritize:

- Deal name.
- Company/contact.
- Deal value.
- Assigned staff.
- Important dates.
- Relevant status.

Use consistent card spacing and clear drag-and-drop feedback.

---

# 8. CSS UTILITY CLASSES

Preserve and reuse existing shared utilities in `src/index.css`.

### `.studio-card`

- Background: `#FFFFFF`
- Border: `rgba(15,23,42,0.08)`
- Radius: 12px

### `.studio-card-subtle`

- Background: `#F4F7FA`
- Border: `rgba(15,23,42,0.06)`
- Radius: 12px

### `.studio-modal`

- Background: `#FFFFFF`
- Border: `rgba(15,23,42,0.08)`
- Radius: 16px
- Crisp backdrop scrim.

### `.studio-input`

- Background: `#FFFFFF`
- Border: `rgba(15,23,42,0.12)`
- Radius: 8px
- Focus ring: `#2563EB/20`

### `.studio-segmented`

- Background: `#F1F5F9`
- Border: `rgba(15,23,42,0.06)`
- Parent radius: 8px
- Child radius: 6px

### `.studio-press`

`active:scale-[0.98] transition-transform cursor-pointer`

### `.studio-animate-in`

Crisp 150ms opacity and slight scale entrance animation.

Reuse existing utilities instead of creating duplicate classes with slightly different styling.

---

# 9. INTERACTION AND MOTION

All interactive controls must provide clear visual feedback.

Apply `.studio-press` to:

- Buttons.
- Tabs.
- Action icons.
- Clickable navigation items.
- Interactive controls where appropriate.

Motion guidelines:

- State changes: approximately 100ms.
- Surface entrance: approximately 150–180ms.
- Surface exit: approximately 120ms.

Use the existing 150ms `.studio-animate-in` behaviour unless a component has a justified existing interaction pattern.

Avoid excessive bounce, spring effects and decorative transitions.

Respect reduced-motion preferences.

---

# 10. PAGE DESIGN GUIDELINES

All Veylo modules must follow the same visual language while retaining layouts appropriate to their functionality.

## Dashboard

- Prioritize important business metrics.
- Use compact KPI cards.
- Maintain clear chart hierarchy.
- Avoid unnecessary decorative charts.
- Make quick actions easy to discover.

## Pipeline and Deals

- Clear Kanban and table views.
- Readable deal values.
- Consistent stage colours.
- Useful filters.
- Clear deal creation and editing actions.

## Contacts and Leads

- Information-dense contact tables.
- Clear lifecycle stages.
- Readable contact details.
- Consistent filters and search.
- Easy access to related company and deal information.

## Companies

- Clear company information.
- Related contacts and deals.
- Consistent organization hierarchy.
- Compact company detail views.

## Quotes and Invoices

- Professional document editing experience.
- Clear itemized pricing.
- Readable totals.
- Strong numerical alignment.
- Consistent document previews.

## Activities and Tasks

- Clear due dates.
- Readable task status.
- Priority hierarchy.
- Compact activity timelines.
- Distinct overdue and completed states.

## Files

- Clear file organization.
- Consistent file metadata.
- Understandable upload and recovery states.
- Appropriate file previews.

## Scheduler

- Clear calendar and booking interfaces.
- Readable date and time information.
- Consistent scheduling controls.

## Reports

- Strong data hierarchy.
- Readable charts and tables.
- Consistent date filters.
- Clear numerical formatting.

## CRM History

- Overview, calendar and table arranged vertically.
- Clear lifecycle event presentation.
- Readable timestamps.
- Consistent status indicators.
- Clear record timelines.

## Veylo AI

- Full-page dual-pane workspace.
- Left task/context rail.
- Large central conversation and result area.
- Clear progress states.
- Structured result presentation.
- Consistent confirmation controls.

## Settings and Billing

- Clean, full-width layouts.
- Logical internal sections.
- Consistent forms.
- Avoid unnecessary narrow containers.
- Use sensible maximum widths only where forms require them.

---

# 11. RESPONSIVE DESIGN

The interface must work across desktop, tablet and mobile.

## Desktop

- Full navigation sidebar.
- Efficient content width.
- Information-dense tables.
- Appropriate multi-column layouts.

## Tablet

- Collapsible 64px icon rail where appropriate.
- Adaptive grids.
- Usable table overflow.
- Accessible controls.

## Mobile

- Mobile-appropriate navigation.
- Responsive cards and forms.
- Touch-friendly action controls.
- Readable tables with intentional horizontal scrolling or suitable mobile layouts.
- Drawers and dialogs must fit the viewport.
- Avoid horizontal page overflow.
- Maintain clear page hierarchy.

Do not simply shrink the desktop interface.

Redesign component layouts appropriately for smaller screens.

---

# 12. ACCESSIBILITY

Maintain accessible interaction and readable contrast.

Requirements:

- Visible keyboard focus.
- Appropriate text contrast.
- Semantic HTML.
- Proper form labels.
- Accessible button names.
- Keyboard-operable controls.
- Clear validation messages.
- Reduced-motion support.
- Adequate touch target sizes.

Never communicate important status using colour alone.

---

# 13. DESIGN REFERENCE RULES

When HTML design references are available:

1. Inspect the actual reference files.
2. Identify their corresponding application screens.
3. Study their layouts and component hierarchy.
4. Preserve the intended visual direction.
5. Reuse shared design patterns.
6. Implement the layouts using existing React components and application logic.
7. Verify the rendered application against the references.
8. Test light and dark themes.
9. Test desktop, tablet and mobile.

Do not assume a reference exists without locating it.

Do not overwrite or modify original reference files.

Do not claim visual matching based only on successful compilation.

---

# 14. DESIGN IMPLEMENTATION RULES

Before changing UI:

- Inspect the actual existing design instructions.
- Inspect the existing shared components.
- Inspect the relevant page implementation.
- Identify inconsistent styling.
- Reuse existing design utilities.
- Avoid unnecessary component rewrites.

After changing UI:

- Check layout alignment.
- Check spacing.
- Check typography.
- Check colours.
- Check borders and radii.
- Check hover, focus and active states.
- Check empty, loading and error states.
- Check both themes.
- Check responsive layouts.

Do not introduce a second design system.

Do not change business logic when performing a visual-only redesign unless explicitly required.

---

# 15. FINAL DESIGN PRINCIPLE

**Every Veylo CRM screen must feel like part of one coherent Precision Studio product.**

The interface should be:

- Professional.
- Precise.
- Information-dense.
- Consistent.
- Readable.
- Responsive.
- Accessible.
- Visually restrained.

Avoid unnecessary decoration and generic SaaS aesthetics.

**Design for clarity, speed and confidence in everyday business work.**