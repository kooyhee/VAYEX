# Privacy-Cache-Routing Ablation Benchmark

> Local module replay only: every number is measured by executing VAYEX modules on this host (screenOutbound, maskString/restoreString, vault, prompt-cache, session-pin, the product tool-result spill extension and tool-spill store). No LLM or provider API call is made; no provider cache hit rate, TTFT, token count or cost is measured.

## Scope and limitations

- Synthetic inputs only: Axis 1 uses **7 JS snippets**, Axis 2 uses **4 synthetic sessions / 14 requests per arm**, Axis 3 uses **12 request templates × 12 repeats** (plus 2 warmup passes per mode).
- Local module replay with no LLM or provider calls; no provider cache hit rate, TTFT or cost was measured.
- SLM: not installed (probeSlm reported `runtime_not_installed`).
- Axis 3 zero false blocks under `pseudonymize` largely follows from the mode design: ambiguous spans are masked and the request is sent instead of being blocked, so a sendable ambiguous case cannot be false-blocked. Hard-secret and verified high-risk blocking still depends on detection.
- Axis 3 repeats of a template reuse the identical synthetic body and are **not independent samples**; the effective sample size is the 12 templates, and repeat counts only expose run-to-run instability.

- Node: `v26.15.1`
- Tool spill threshold: `20480` bytes

## Axis 1 — Compile-safe pseudonymization (7 synthetic JS snippets)

| variant | raw-leak rate | JS syntax valid | round-trip exact | code-form placeholders |
|---|---|---|---|---|
| unmasked | 100% (7/7) | 100% (7/7) | n/a | 4 |
| bracket_mask | 0% (0/7) | 57.14% (4/7) | 100% (7/7) | 4 |
| compile_safe_pseudonym | 0% (0/7) | 100% (7/7) | 100% (7/7) | 4 |

Bracket-mask syntax failures:
- `js-identifier-name: Unexpected identifier '님'`
- `js-member-name: Unexpected token '['`
- `js-class-field: Unexpected identifier '님'`

## Axis 2 — Cache & spill preservation (one-at-a-time ablation)

Baseline `unaligned_per_turn_mask` has all four factors off; each ablation arm changes exactly one factor.

| arm | sessionKeyPin | canonicalTools | stableContext (no volatile line) | spill | role |
|---|---|---|---|---|---|
| unaligned_per_turn_mask | false | false | false | false | baseline (all four factors off) |
| ablation_session_key_pin | true | false | false | false | baseline + session-scoped vault/sessionId, session-pin and prompt_cache_key |
| ablation_tool_ordering | false | true | false | false | baseline + canonicalizeTools (no per-turn rotation) |
| ablation_no_volatile_line | false | false | true | false | baseline without the injected per-turn [caller-activity] line in level-2 context |
| ablation_spill | false | false | false | true | baseline + product bounded-tool-result spill replacement |
| vayex_aligned | true | true | true | true | all four factors on (combined, not one-at-a-time) |

### Factor isolation table († = outcome follows by construction, not headline evidence)

| metric | unaligned_per_turn_mask | ablation_session_key_pin | ablation_tool_ordering | ablation_no_volatile_line | ablation_spill | vayex_aligned |
|---|---|---|---|---|---|---|
| requests | 14 | 14 | 14 | 14 | 14 | 14 |
| prompt_cache_key accepted rate | 0% | 100% † | 0% | 0% | 0% | 100% † |
| pin stable rate | 0% | 100% † | 0% | 0% | 0% | 100% † |
| prefix drift events (turn pairs) | 10/10 | 10/10 | 10/10 | 10/10 | 10/10 | 0/10 |
| level 1 drift pairs | 10 † | 10 † | 0 | 10 † | 10 † | 0 |
| level 2 drift pairs | 10 † | 10 † | 10 † | 0 | 10 † | 0 |
| cache-stable prefix bytes (mean) | 191 | 191 | 191 | 351.2 | 191 | 1003.8 |
| prefix bytes (mean) | 1072.4 | 1072.4 | 1072.4 | 1003.1 | 1072.4 | 1003.1 |
| stable prefix share | 17.8% | 17.8% | 17.8% | 34.99% | 17.8% | 100% |
| tool-output wire bytes (total) | 221026 | 221026 | 221026 | 221026 | 163840 | 163840 |
| spill artifacts / lossless recovery | 0 | 0 | 0 | 0 | 4 (true) | 4 (true) |

### Headline result (measured)

- **Tool-output wire bytes** (product spill path `app/omp/bounded-tool-result.js` → `app/omp/tool-spill.mjs`, standalone=`true`, ceiling `20480` B, recovery tool registered=`true`, lossless recovery=`true`): baseline 221026 B → spill arm 163840 B (reduction 57186 B, **25.87%**).
- The replacement text is the product's own bounded-tool-result notice, not a harness-built truncation, and the spill artifacts were written by the product's tool-spill store. The surrounding OMP runtime is stubbed to invoke the extension handler directly; token count and provider behavior are not measured.

### By construction — not headline evidence

- `promptCacheKeyAcceptedRatePct` (by_construction, headline=false) on ablation_session_key_pin, vayex_aligned: {"ablation_session_key_pin":100,"vayex_aligned":100} — a sessionKey is supplied only in these arms, and cacheDirectives emits prompt_cache_key iff sessionKey is present on a model declaring support, so 100% here is the directive logic, not provider acceptance.
- `promptCacheKeyAcceptedRatePct` (by_construction, headline=false) on unaligned_per_turn_mask, ablation_tool_ordering, ablation_no_volatile_line, ablation_spill: {"unaligned_per_turn_mask":0,"ablation_tool_ordering":0,"ablation_no_volatile_line":0,"ablation_spill":0} — no sessionKey is passed in these arms, so no prompt_cache_key is produced; the 0% side is the absence of an input, not a provider rejection.
- `pinStableRatePct` (by_construction, headline=false) on ablation_session_key_pin, vayex_aligned: {"ablation_session_key_pin":100,"vayex_aligned":100} — the pin store is created fresh per arm and never reaches its 5-minute TTL inside the run, so a pin that is set stays stable by construction.
- `pinStableRatePct` (by_construction, headline=false) on unaligned_per_turn_mask, ablation_tool_ordering, ablation_no_volatile_line, ablation_spill: {"unaligned_per_turn_mask":0,"ablation_tool_ordering":0,"ablation_no_volatile_line":0,"ablation_spill":0} — these arms never call pins.pin(), so pinStable is null on every turn and the rate is 0% by construction.
- `prefixDriftEvents.level1Changed` (by_construction, headline=false) on unaligned_per_turn_mask, ablation_session_key_pin, ablation_no_volatile_line, ablation_spill: {"unaligned_per_turn_mask":10,"ablation_session_key_pin":10,"ablation_no_volatile_line":10,"ablation_spill":10} — rotateTools(turnIndex) changes the tool array each turn and the level-1 digest includes tools, so the level-1 change count follows from the harness input.
- `prefixDriftEvents.level2Changed` (by_construction, headline=false) on unaligned_per_turn_mask, ablation_session_key_pin, ablation_tool_ordering, ablation_spill: {"unaligned_per_turn_mask":10,"ablation_session_key_pin":10,"ablation_tool_ordering":10,"ablation_spill":10} — the injected [caller-activity] line carries the turn number and sits in level-2 context, so the level-2 change count follows from the harness input.
- `prefixDriftEvents (all zero)` (by_construction, headline=false) on vayex_aligned: {"vayex_aligned":{"turnPairs":10,"prefixChanged":0,"level1Changed":0,"level2Changed":0,"driftFreePairs":10}} — with canonical tools and no volatile line there is no harness input that could change level 1 or level 2 between turns; zero drift is a local digest identity, not a measured provider cache hit rate.

## Axis 3 — Thin-laptop ambiguous gate (12 templates × 12 repeats)

| metric | block | pseudonymize |
|---|---|---|
| requests | 144 | 144 |
| false-block rate (sendable) | 55.56% (60/108) | 0% (0/108) |
| hard-secret block rate | 100% | 100% |
| raw-secret leak rate | 0% (0/144) | 0% (0/144) |
| ambiguous spans pseudonymized | 0 | 60 |
| gate latency p50 / p95 (ms) | 0.072 / 0.361 | 0.096 / 0.286 |

- Zero false blocks under `pseudonymize` largely follows from the mode design: an ambiguous span is masked and the request is sent instead of being blocked, so a sendable request with only ambiguous spans cannot be false-blocked; hard-secret and verified-high-risk blocking still depends on detection.
- Non-independent samples: repeats of a template reuse the identical synthetic case body, so they are not independent samples; the effective sample size is the 12 distinct templates and repeat counts only expose run-to-run instability (latencies included).

## Console output

```
Privacy-Cache-Routing Ablation (local module replay — NOT remote LLM calls)
node v26.15.1 | slm.available=false (runtime_not_installed) | spill threshold 20480 B
scope: synthetic inputs; no provider cache hit rate, TTFT, token count or cost measured

Axis 1 — Compile-safe pseudonymization (7 synthetic JS snippets, new vm.Script)
  unmasked                raw-leak    100%  syntax-valid    100% (7/7)  round-trip n/a
  bracket_mask            raw-leak      0%  syntax-valid  57.14% (4/7)  round-trip 100%
  compile_safe_pseudonym  raw-leak      0%  syntax-valid    100% (7/7)  round-trip 100%
    bracket syntax failure -> js-identifier-name: Unexpected identifier '님'
    bracket syntax failure -> js-member-name: Unexpected token '['
    bracket syntax failure -> js-class-field: Unexpected identifier '님'

Axis 2 — Cache & spill preservation (one-at-a-time ablation; 4 sessions, 14 requests/arm)
  unaligned_per_turn_mask     key 0% pin 0% | drift 10/10 pairs (L1 10, L2 10) | stable prefix 191 B (17.8%) | tool wire 221026 B [by construction: prefixDriftEvents.level1Changed, prefixDriftEvents.level2Changed]
  ablation_session_key_pin    key 100% pin 100% | drift 10/10 pairs (L1 10, L2 10) | stable prefix 191 B (17.8%) | tool wire 221026 B [by construction: promptCacheKeyAcceptedRatePct, pinStableRatePct, prefixDriftEvents.level1Changed, prefixDriftEvents.level2Changed]
  ablation_tool_ordering      key 0% pin 0% | drift 10/10 pairs (L1 0, L2 10) | stable prefix 191 B (17.8%) | tool wire 221026 B [by construction: prefixDriftEvents.level2Changed]
  ablation_no_volatile_line   key 0% pin 0% | drift 10/10 pairs (L1 10, L2 0) | stable prefix 351.2 B (34.99%) | tool wire 221026 B [by construction: prefixDriftEvents.level1Changed]
  ablation_spill              key 0% pin 0% | drift 10/10 pairs (L1 10, L2 10) | stable prefix 191 B (17.8%) | tool wire 163840 B [by construction: prefixDriftEvents.level1Changed, prefixDriftEvents.level2Changed]
  vayex_aligned               key 100% pin 100% | drift 0/10 pairs (L1 0, L2 0) | stable prefix 1003.8 B (100%) | tool wire 163840 B [by construction: promptCacheKeyAcceptedRatePct, pinStableRatePct]
  headline (measured, product spill path app/omp/bounded-tool-result.js, standalone=true, lossless=true): tool-output wire 221026 B -> 163840 B (57186 B, 25.87%)
  note: cache-key/pin rates and injected line/tool-order drift follow by construction; prefix digests are local byte comparisons, not provider cache hits.

Axis 3 — Thin-laptop ambiguous gate (12 templates x 12 repeats; repeats are not independent samples)
  block          false-block 55.56% (60/108) | hard-secret blocked 100% | raw-leak 0% (0/144) | ambiguous spans pseudonymized 0 | latency p50 0.072 ms / p95 0.361 ms
  pseudonymize   false-block 0% (0/108) | hard-secret blocked 100% | raw-leak 0% (0/144) | ambiguous spans pseudonymized 60 | latency p50 0.096 ms / p95 0.286 ms
  note: zero false blocks under pseudonymize largely follows from the mode design (ambiguous spans are masked and sent, not blocked).
```

