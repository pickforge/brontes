# Pointer track schema (v1)

- `schema`: `pickforge.pointer-track`, `version`: `1`.
- `runId`: evidence run identifier.
- `coordinateSpace`: `xvfb-root` (the verified owned Xvfb root window).
- Coordinates are capture pixel indices before video scaling. Pixel `(x, y)` has its center
  at `(x + 0.5, y + 0.5)`, so consumers add `0.5` when drawing at pixel centers.

## Clock and ordering

- `clock.source`: `wall-clock-action-records`.
- `clock.approximate`: always `true`.
- `clock.origin`: earliest included action start time in UTC, or `null` for an empty track.
- Events sort by action start time, using report order for ties. Timestamps can reflect
  clock adjustments, scheduling delays, and concurrent actions.
- The track logs discrete recorded actions, not continuous pointer motion or a screen
  recording.

## Event fields

- Required: 1-based `sequence`, `milliseconds` from `clock.origin`, `actionId`, `kind`
  (`move`, `click`, `double-click`, `drag`, or `scroll`), `point` (`x`, `y` pixel
  indices), and `inputState` (`attempted` or `completed`; `attempted` may have caused no
  visible change).
- Optional: `durationMs` (finite non-negative duration when known), `dragStart` (`x`, `y`
  when known), and `wheelSteps` (signed integer `x`, `y`; positive scrolls right/down,
  negative scrolls left/up).

## Inclusion and versioning

- Includes only verified root points with `attempted` or `completed` input, even when an
  action has no screenshot.
- Excludes older records without coordinate space or input state, records with invalid
  start times, and all keyboard actions, text, key names, typed lengths, target names, and
  glyph labels.
- Readers must verify `schema` and `version`. Optional fields may be added in version `1`;
  changing existing meanings, required fields, or coordinate conventions requires a new
  version.
