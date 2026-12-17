# Plan: computer-vision tracing

**Status:** planned 2026-12-17, not started. Begin with phase 1.

**Goal:** better course geometry, with less review time per course, than the hand tracing in
`.claude/skills/trace-course-holes`. The model replaces the tracing step. The review gates in
`CLAUDE.md` stay.

## Approach

Build on an existing model instead of training one from scratch:
[ariadgolf/golf-course-segmentation](https://huggingface.co/ariadgolf/golf-course-segmentation)
(Apache 2.0; pin revision `8a0380e09d9a607c01a7bb24538396158f3c2c9c`).

- U-Net / ResNet-34. Input is 512x512 tiles of raw uint8 R, G, B, near-infrared at 0.6 ground metres per pixel.
- Trained on USDA NAIP imagery with OSM labels: 4,665 tiles, 790 courses.
- Use the card's normalization and its water-into-background step, or most bare ground comes out as water.
- A companion model, [golf-tee-box-detector](https://huggingface.co/ariadgolf/golf-tee-box-detector),
  finds tee boxes at known tee locations at 0.3 m.

Scores reported on the model card (not reproduced by us):

| Feature | Score | Plan |
|---|---|---|
| Green | 84.5% recall, 80.4% precision (IoU >= 0.5); matched IoU 0.82 | Use as draft |
| Fairway | pixel IoU 0.636 | Use as draft |
| Bunker | pixel IoU 0.563 | Draft, needs cleanup |
| Tee | pixel IoU 0.331 | Try the tee model |
| Water | pixel IoU 0.034 | Don't use; take OSM or trace |

For comparison, our hand tracing averaged IoU 0.82 against OSM on six Crooked Tree greens, with
front and back edges within 3 yards. It was told where the greens were, so the two aren't equivalent.

More data alone is unlikely to help: the authors added about 25% more tiles and gained 14 greens of
1,181. The gains should come from what the model doesn't use: hole lines, pins, scorecard yardages,
sharper imagery, lidar and cleaner labels.

## Phases

### 1. Try it as is (no training)
Run both models on Crooked Tree in a scratch folder, without touching the live map or Supabase.
Compare with `data/crooked_tree_tucson.geojson`, which the user reviewed and approved.

- Score green front/back edge error in yards, IoU per type, and missed and false features.
- Score holes 1, 2, 9, 10, 11 and 18 (OSM shapes) separately from the 12 we traced.
- Produce side-by-side overlays for the user to judge.
- Repeat on the three Starr Pass nines.

**Continue if** it finds most greens with edges mostly within 3 yards, and the user prefers its
fairways or finds them quicker to fix. Otherwise keep the current skill.

### 2. Add course knowledge (no training)
- Assign shapes to holes by nearest line; drop greens far from any line end.
- Flag holes with no green, tee or fairway, and trace those with the skill.
- Use scorecard yardage to find and pick back tees.
- Turn masks into smooth outlines in the skill's shape format, so `trace.py check` and `merge.mjs`
  work unchanged. Give model shapes their own `source` value.

**Continue if** review takes less time than with the current skill.

### 3. Fine-tune (only where phase 2 still falls short)
- Candidates: 0.3 m imagery for tees and bunkers, lidar slope as an extra input, reviewed courses as clean labels.
- Split by course, never by tile.
- Needs a faster imagery source than the USGS image server, which took over 10 minutes for one
  course. Use the same source for training and prediction.

**Continue if** it beats phase 2 on held-out courses.

### 4. Put it in the skill
Add a `predict` command, and keep each draft so corrections can be measured and reused as training data.

## Fair testing

- The card says AZ, CO, GA, IA and OR were held out of training. Our Arizona courses (Crooked Tree,
  Starr Pass) are therefore fair tests. Our California courses may have been trained on, so don't
  quote scores from them as evidence.
- All of those are Tucson desert courses. Add a tree-lined course from a held-out state before trusting results generally.
- OSM isn't ground truth. Look at the overlays as well as the scores.

## Start now, before phase 1

Save a copy of each draft before the user edits it. Draft versus final is the only direct measure of
quality and review effort.

## Rules and open questions

- No Mapbox imagery for training or tracing (terms bar commercial use).
- Leave the 84 `user_draw` shapes out of training: the files don't record which imagery they were traced from.
- Apache 2.0 needs LICENSE and NOTICE kept, and changes stated, if the weights are shared.
- **Open:** OSM labels are ODbL. Check what that means for releasing a fine-tuned model.

## Data available

| | Our database | OSM, US |
|---|---|---|
| Greens | 433 | 196,565 |
| Fairways | 446 | 197,091 |
| Tees | 1,315 | 463,190 |
| Bunkers | 1,157 | not counted (query timed out) |
| Hole lines | - | 161,580 |

Ours: 26 courses, 432 holes, 20 of the courses in California. Counted December 2026.
Training hardware on hand: M4 Pro, 48 GB.
