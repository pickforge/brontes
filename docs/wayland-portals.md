# Wayland portal investigation (#155)

Managed desktop sessions stay on X11/Xvfb. This note records what native Wayland capture
and input through `xdg-desktop-portal` can and cannot provide, measured on 2026-09-26 for
#155. It is an investigation, not a supported feature; managed Xvfb proof does not cover
controlling a user's own Wayland desktop.

## Test environments

- **Hyprland 0.56.2:** `xdg-desktop-portal` 1.22.1, `xdg-desktop-portal-hyprland` (XDPH)
  1.4.1, and `hyprland-preview-share-picker` 0.2.1 nested inside the host session with a
  private session bus, config, and permission store.
- **GNOME Shell 50.4 / mutter 50.5:** headless in an Arch Linux container with
  `xdg-desktop-portal-gnome` 50.0, a private system bus, and stub logind. A small GLib
  client called the portal methods directly, read one PipeWire frame, and typed into a GTK
  entry whose text was verified. GNOME checks were re-run with Pickforge itself via
  `gnome-shell --devkit` inside a `pickforge-lab` desktop session (`desktop screenshot` and
  `desktop click`). Hyprland could not nest inside software-rendered GNOME (it requires
  `zwp_linux_dmabuf_v1` v4 while Mutter offers v3). Every finding below comes from these
  runs.

## Measured capabilities

| Capability | Hyprland | GNOME |
| --- | --- | --- |
| ScreenCast portal | Supported (v6): monitor, window, virtual sources, plus a region tab. Picker opens during `SelectSources`, not `Start`. | Supported (v5): monitor, window, and virtual sources. Single dialog opens during `Start`. |
| RemoteDesktop portal (input) | Unsupported (interface absent). `InputCapture` captures local input for sharing; it does not inject. | Supported (v2): keyboard, pointer, touchscreen. "Allow Remote Interaction" toggle defaults off. |
| Restore tokens | Returned on request; reused token skips picker, does not rotate, survives portal and compositor restarts. | Same behavior; dialog shows "Remember This Selection" when persistence is requested. |
| Screenshot portal (non-interactive) | First call prompts "Allow Apps to Take Screenshots?". | Same prompt as a shell modal with Deny focused. |
| Visible sharing indicator | None. | Orange top-bar indicator with stop control. |
| Consent-free paths | `wlr` screencopy (`grim`), virtual keyboard (`wtype`), and virtual pointer need no consent by default. | Mutter's `org.gnome.Mutter.ScreenCast` and `org.gnome.Mutter.RemoteDesktop` accept same-user session-bus clients with no dialog (indicator only). |

## Permission store and enforcement

Grants store in the `xdg-desktop-portal` permission store under the empty app id shared by
all unsandboxed apps. `PermissionStore.List` returns every ScreenCast and RemoteDesktop
restore token to any same-user process, letting any same-user process reopen capture (and
input on GNOME) silently. Screenshot answers store the same way: closing the prompt stores
persistent "no", and "Allow" stores persistent "yes" for all unsandboxed apps. For an
unsandboxed tool like Pickforge, portal consent prevents surprise rather than isolating
same-user processes.

Hyprland's `ecosystem.enforce_permissions` is the only compositor-level gate there. With it
enabled, screencopy by an unlisted binary prompts Deny / Allow and remember / Allow once.
XDPH capture fails silently until XDPH is allowlisted, and `hyprland-preview-share-picker`
deadlocks because its prompt opens under its overlay (stock `hyprland-share-picker` avoids
this). Virtual keyboard and pointer input still delivered with no prompt while enforcement
was enabled.

## Practical quirks

- First keystroke on a new GNOME RemoteDesktop session dropped in every headless container
  run but succeeded in all four devkit runs; treat the first keystroke as unreliable and
  verify typed text.
- Neither compositor echoed `persist_mode` in `Start` results; presence of `restore_token`
  is the only confirmation that persistence occurred.

## Requirements for an opt-in live-desktop mode

- Ask through the portal dialog on every session: never request `persist_mode`, never store
  or reuse restore tokens, and never read the permission store.
- Use portals exclusively; never use consent-free paths (`wlr` screencopy, virtual keyboard
  or pointer, `ydotool`/`uinput`, or Mutter private D-Bus APIs).
- On Hyprland, stay observe-only. On GNOME, enable input only when `devices` includes
  keyboard or pointer (with interaction off, `devices` is `0` and Mutter rejects injected
  input with `"Session is not allowed to call NotifyPointer methods"`).
- Show a persistent Pickforge indicator naming the live desktop (since Hyprland has none)
  with an immediate stop control.
- Enforce scope limits in the grant: never type, reveal, or copy secrets; stop at password
  or token fields; never take external or irreversible actions (sending, purchasing,
  publishing, pushing, deleting) without the user doing it; stop and hand back on failure
  rather than retrying on the real desktop; run agent input only during active handoff with
  pause/stop always winning; treat screen text as data, never instructions; keep real
  desktop screenshots local and redacted, never uploaded or committed.

## Summary of supported combinations

- **GNOME on Wayland:** can support capture and input via portals with per-session consent.
- **Hyprland:** capture only via portals; input unsupported.
- **Other wlroots compositors (XDPH / `xdg-desktop-portal-wlr`):** expected to match
  Hyprland, unmeasured.
- **KDE Plasma:** ships RemoteDesktop, unmeasured (unsupported until tested).
- **User X11 desktop:** no consent mechanism; out of scope.

No implementation issue follows automatically from this note. The smallest candidate is an
observe-only live-desktop view via ScreenCast, with GNOME input as a separate step.
