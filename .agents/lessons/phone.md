---
read_when: changing the phone companion app, phone sessions or their protocol
paths:
  - "companion/android/**"
  - "packages/android/src/phone/**"
  - "packages/mcp-server/src/tools/phone.ts"
  - "packages/cli/src/commands/phone.ts"
  - "docs/phone-control.md"
---

# Phone control

- Judge a gesture by where it lands and lifts, not by its name. A swipe of a few pixels, or one that ends on the same control, is a tap to Android and must pass the same guard.
  _Session review · 2026-12-27_ _Enforced:_ review
- Fail closed when Android cannot name the front app. During a transition the window root is null, and a guard that skips null lets a bank or the Brontes app through.
  _Session review · 2026-12-27_ _Enforced:_ review
- Take addresses only from networks with `TRANSPORT_VPN`. Mobile carriers also use 100.64.0.0/10.
  _Session review · 2026-12-27_ _Enforced:_ review
- Keep binder calls such as the keyguard check outside the lock that a human touch needs. On a busy phone the touch waited more than 500 ms.
  _Session review · 2026-12-27_ _Enforced:_ review
- Derive the accessibility switch from the session, never from the caller. A late release or a slow start otherwise leaves it on, which some banking apps report as fraud.
  _Session review · 2026-12-27_ _Enforced:_ review
- Set `directBootAware` on each component and use device protected storage explicitly. Test a restart with a PIN before the first unlock.
  _Session review · 2026-12-27_ _Enforced:_ review
- Tell a finger from an injected touch by its device id. The accessibility flag is also set on real touches in Android 15.
  _Session review · 2026-12-27_ _Enforced:_ review
- Never ask a window for its root in a loop while an app starts. The question holds the start up for five seconds. Wait for window events, then ask once.
  _Session review · 2026-12-27_ _Enforced:_ review
- Do not tell which app is in front from the last window event. The home screen may report itself after the app it opened, and the start then waited for its full time limit. Match the id of the front window with the ids in the reports, without asking the app.
  _Session review · 2026-12-28_ _Enforced:_ review
- Guard every overlay call in a service callback. Android can deliver a configuration change before the service has connected.
  _Session review · 2026-12-28_ _Enforced:_ review
- Compare the whole label, with its numbers and their order, when an earlier yes stands for a control. A yes for "Delete 2 photos" must not reach "Delete 20 photos".
  _PR review · 2026-12-28_ _Enforced:_ test
- End an interrupted gesture where the approved one would have ended. Lifted halfway, a slow scroll that began on a button is a tap on it.
  _PR review · 2026-12-28_ _Enforced:_ review
- Android writes money with a no-break space, as in "R$ 50,00". Match `\p{Zs}` beside `\s`.
  _PR review · 2026-12-28_ _Enforced:_ test
- An error text for an agent must not teach it to confirm its own action. Say who has to say yes.
  _PR review · 2026-12-28_ _Enforced:_ test
- Check control again right before an action that follows slow questions to Android, and give it a deadline. A person can press Stop meanwhile, and the phone then moved in their hands.
  _PR review · 2026-12-28_ _Enforced:_ review
- A blocked app can already be open when the accessibility service starts, and no window event tells about it. Check the app in front when the agent takes the phone.
  _PR review · 2026-12-28_ _Enforced:_ review
- Keep every overlay off the controls the person needs, not only off the point the agent taps. The capsule once lay on the Accept button of a request that arrived while the agent waited.
  _Owner report · 2026-12-28_ _Enforced:_ test
- Ask for the content of a window only after its app has sent an event of its own. Android's window events come before the app has started.
  _Session review · 2026-12-28_ _Enforced:_ review
- Freeze the capsule while a finger is on its button. A redraw on touch down shrank it, and the finger then lifted outside **Stop**, so the session stayed open.
  _PR review · 2026-12-28_ _Enforced:_ review
- Keep the button of the capsule in one place while its words get longer or shorter. At the left edge it slid away, and a tap on **Give back** reached the app below.
  _Session review · 2026-12-28_ _Enforced:_ review
- Right after a give back the app in front is the choice of the person, although the agent holds control. Do not count it as the agent's until its first command.
  _PR review · 2026-12-28_ _Enforced:_ review
- Show on the phone when the agent waits for the person. The capsule said "Thinking" while both waited for each other, and the request of the other app ran out.
  _Owner report · 2026-12-28_ _Enforced:_ review
