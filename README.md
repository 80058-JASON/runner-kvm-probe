# Forkpool — warm-template agent sandboxes on virtax

Boot one template machine, warm it up (deps, repo, model), capture a
**point**, then **fork** N machines from that point. Each fork continues
from the same instant with processes already running — agent tasks start
without cold boot or setup. Idle forks **hibernate**; every fork is
**metered** (wall time, execs, bytes out).

Built for the virtax holiday hackathon (21 Dec 2026 – 2 Jan 2027).
Roadmap fit: "Apps on top — AI sandboxes" + "Integration points — metering".

## Status

- `src/forkpool.ts` — pool: `warm()` → `fork()` → `runAll()` → `hibernate()` / `release()`
- `src/meter.ts` — per-fork usage metering (pure logic)
- `test/smoke.mjs` — end-to-end smoke test against `virtax/testing` fake
  control plane. **Verified passing locally, no KVM needed:**

```
VIRTAX_API=127.0.0.1:7400 VIRTAX_API_KEY=test \
  node --experimental-strip-types test/smoke.mjs
# template booted, point captured, 3 forks ran tasks in parallel, meter OK
```

## Next (needs a KVM host, kernel ≥ 6.17)

1. Install virtax on one server (`docs.virtax.dev/setup/one-server`).
2. Point `VIRTAX_API`/`VIRTAX_API_KEY` at the cluster; same code runs for real.
3. Benchmark: fork-from-point latency vs cold boot + setup, N=1/10/50.
4. Demo video (≤3 min): warm template → fork 10 agent sandboxes → divergent
   tasks → metering report → hibernate/wake.

## What was built during the hackathon

Everything in this repo. The virtax SDK (`virtax` npm package) is a
third-party dependency under Apache-2.0.

## Real-hardware benchmark (GitHub Actions)

`.github/workflows/benchmark.yml` runs the whole thing on a GitHub
`ubuntu-24.04` runner (kernel 7.0.0, `/dev/kvm` present, AMD-V `svm` —
verified by the probe workflow): opens `/dev/kvm` via a udev rule,
installs a single-server virtax cluster on the runner itself over
self-SSH (`virtax-install up`, checksum-verified release), then runs
`bench/bench.mjs`:

- cold baseline x3: fresh machine from OCI image -> first exec
- warm one template, capture a point
- fork 10 machines in parallel from the point, divergent tasks reading
  warmed state, all metered
- hibernate + wake one fork, verify state survives

Evidence (`bench.json` + `bench.log`) is uploaded as the
`benchmark-evidence` workflow artifact. No secrets are committed; the
operator key is generated on the runner, masked, and dies with it.
