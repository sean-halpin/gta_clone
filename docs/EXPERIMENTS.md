# Experiments

Log technical spikes, prototypes, performance tests, and design experiments here — including failed ones, so future agents know what was already tried.

## Template

Copy this structure for each new entry:

```markdown
### YYYY-MM-DD — Short Title

- **Goal / Hypothesis:** What we wanted to learn or test.
- **Approach:** What was tried (libraries, settings, architecture, etc.).
- **Result:** What actually happened (include metrics if relevant).
- **Decision:** Keep / Revert / Defer — and why.
```

## Log

### 2026-12-28 — Manhattan Architectural Authenticity Pass (Art Deco, Beaux-Arts, International)

- **Goal / Hypothesis:** Pushing material contrast and geometric silhouette separation between the three styles will eliminate the checkerboard Art Deco read, wedding-cake setbacks, and masonry-looking glass towers while keeping draw calls instanced and avoiding rooftop prop overlaps.
- **Approach:**
  - **Art Deco:** Recessed dark slate spandrels & lintels (`0.22m` behind continuous stone piers with fluted ribs) for vertical racing stripes; replaced utility bulkhead/water tower on Art Deco peaks with a centered stepped pyramidal cap, octagonal illuminated lantern, metallic fins, and telescoping spire; added asymmetric street-facing setback offsets (`offsetZ`) and taller main shaft ratios.
  - **Beaux-Arts:** Deepened overhanging classical cornice (`~1.0m` projection) with bolder dentil blocks; kept cedar water towers exclusively on flat utility roofs spaced outside the bulkhead/HVAC footprints.
  - **International:** Converted window bays to continuous floor-to-ceiling tinted curtain walls with thin flush aluminum mullions (`0.055–0.065m`) and subtle vertical I-beam ribs, and omitted heavy masonry corner posts.
- **Result:** All 13 unit tests pass (including regression checks for `setbackCap` depth, non-overlapping setback/crown counts, no Art Deco water tower, no International masonry corners, and Beaux-Arts cornice projection >= `1.0m`), typecheck clean, build clean.
- **Decision:** Keep.
