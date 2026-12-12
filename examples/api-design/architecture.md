# Checkout API — architecture

> Draft for review. Covers the new idempotent checkout flow and the retry budget.

## Flow

```mermaid
flowchart LR
  C[Client] -->|POST /checkout| G[Gateway]
  G --> A[Auth]
  G --> O[Orders service]
  O -->|reserve| I[(Inventory)]
  O -->|charge| P[Payments]
  P -->|webhook| O
  O --> Q[[Event bus]]
```

## Endpoints

| Method | Path | Idempotent | p95 target |
|---|---|---|---|
| `POST` | `/checkout` | yes (`Idempotency-Key`) | 180 ms |
| `GET` | `/orders/:id` | yes | 40 ms |
| `POST` | `/orders/:id/cancel` | yes | 120 ms |

## Retry budget

Payments are retried at most **3 times** with jittered backoff. A request that
exhausts the budget is parked, not dropped:

```ts
const delay = (attempt: number) =>
  Math.min(2000, 100 * 2 ** attempt) * (0.5 + Math.random());
```

## Open questions

- [x] Keep inventory reservation at 10 minutes
- [ ] Move webhook verification into the gateway?
- [ ] Do we need a separate refunds queue?
