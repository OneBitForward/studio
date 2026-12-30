# {{title}}: specification

Status: draft. Written by the Product Lead from [brief.md](brief.md), together with the prototype in `products/{{name}}/prototype/`. The Director reviews both together. `studio product check {{name}}` fails when they disagree.

How ids work: a screen, flow or requirement is defined where a heading, list item or table row starts with its id (`S-01`, `F-01`, `R-01`). Define each id once; mention it anywhere else (a paragraph that starts with an id only mentions it). Ids inside code blocks and HTML comments do not count. Example:

```text
### S-01 Today
- R-01: A signed-in user sees today's reminders, soonest first.
```

## Problem

## Users

## Jobs to be done

## Scope

### Version 1

### Not in version 1 (non-goals)

## Screens

One heading per screen, `### S-01 Name`. Say what it is for, what is on it, and its key states (empty, loading, error, success).

## Flows

One heading per flow, `### F-01 Name`, then the screens in order (`S-01`, then `S-02`, ...). Each step is a link in the prototype.

## Requirements

One list item per requirement, `- R-01: ...`. Each is testable: someone can say yes or no.

## Data

What is stored, where, for how long, and its classification (public, internal, personal, sensitive). Who can see it.

## Pricing and payments

Plans, prices and every Stripe touchpoint (checkout, portal, webhooks), or "none in version 1".

## Privacy

Personal data collected, consent, export and deletion.

## Success measures

How we will know it works: numbers and dates.

## Risks

## Open questions
