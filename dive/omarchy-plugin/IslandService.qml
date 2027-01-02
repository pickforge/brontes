pragma ComponentBehavior: Bound

import QtQuick
import QtQuick.Layouts
import Quickshell
import Quickshell.Io
import Quickshell.Wayland
import qs.Commons
import qs.Commons as Commons

// Background shell service for Pickforge Brontes Dive:
// L3 Radial Medallion + 100% pure Liquid Glass text ribbon (analytical G2 right-edge
// mercury flex + infinite right-to-left text stream) + B1 floating confirmation pills
// on Wayland's Overlay layer at top-center (aligned 1:1 with Pickforge Lalia at bottom-center).
Item {
  id: root

  property bool running: false
  property bool alwaysAwake: true
  property string divePhase: "off"
  property real audioLevel: 0.0
  property bool hearing: false
  property bool laliaPaused: false
  property bool muted: false
  property string transcriptText: ""
  property string lastActionText: ""
  property var actionOk: null
  property int sttMs: 0
  property string pendingText: ""

  // Pickforge v3 "Marble and Ember" palette (shared L3 blueprint with Lalia).
  readonly property color brandMarble: "#E9E6DF"
  readonly property color brandOnMarble: "#0A0A0B"
  readonly property color brandEmber: "#FF7A1A"
  readonly property color brandMint: "#34D399"
  readonly property color brandAmber: "#F59E0B"
  readonly property color brandMuted: "#8B8B93"
  readonly property color brandInk: "#F2F2F3"

  // Shared L3 geometry constants (1:1 with Lalia).
  readonly property real medallionR: 26.0
  readonly property real pillHeight: 38.0
  readonly property real minPillWidth: 116.0
  readonly property real maxPillWidth: 540.0
  readonly property real pillPadX: 30.0
  readonly property real glyphCoolMs: 320.0

  readonly property bool reducedMotion: Style.duration(180) <= 0
  readonly property bool isConfirming: divePhase === "confirming" && pendingText !== ""
  readonly property bool isWorking: divePhase === "thinking"
  readonly property bool isActing: divePhase === "acting" && lastActionText !== ""
  readonly property bool isMuted: divePhase === "muted" || muted
  readonly property bool isPausedLalia: !isMuted && (divePhase === "paused_lalia" || laliaPaused)
  readonly property bool isQuiet: isMuted || isPausedLalia
  readonly property bool isStarting: divePhase === "starting"
  readonly property bool isIdleAwake: root.running && !isQuiet && !hearing && !isWorking && !isActing && !isConfirming && !isStarting

  // Pure Liquid Glass ribbon blooms only when there is real live text to read.
  readonly property string activeText: computeDisplayText()
  readonly property bool showStrip: root.running && !isQuiet && !isIdleAwake && activeText !== ""
  // B1: hide chin micro-chip in idle awake for an ultra-clean top-center oracle.
  readonly property bool showChinChip: root.running && !isIdleAwake

  // Animation & continuous right-to-left ticker state (zero wakeups at rest).
  property real animTime: 0.0
  property real smoothLevel: 0.0
  property var barHeights: [0.15, 0.20, 0.26, 0.34, 0.40, 0.44, 0.40, 0.34, 0.26, 0.20, 0.15]
  property real processingArc: 0.0
  property real surfaceEnergy: 0.0
  property int elapsedSec: 0
  property real speechStartedMs: 0.0
  property bool wasHearingOrWorking: false

  // Continuous infinite speech tape: never wipes older spoken text while user keeps talking.
  property string tapeHistory: ""
  property string liveSegment: ""
  property string targetText: ""
  property int revealedChars: 0
  property real charAccum: 0.0
  property var charBornMs: []
  property real pillWidth: 140.0
  property real targetPillWidth: 140.0
  property real velPillWidth: 0.0
  property real maxUtteranceWidth: 140.0
  property real measuredTextW: 0.0
  property real visualTextW: 0.0
  property real lastTickMs: 0.0
  property int paintSeq: 0

  readonly property bool hasCoolingGlyphs: {
    if (reducedMotion || !showStrip) return false
    if (revealedChars < targetText.length) return true
    if (charBornMs.length > 0) {
      var newest = charBornMs[charBornMs.length - 1] || 0
      return (Date.now() - newest) < (glyphCoolMs + 80)
    }
    return false
  }
  readonly property bool isGliding: Math.abs(root.pillWidth - root.targetPillWidth) > 0.6 || Math.abs(root.visualTextW - root.measuredTextW) > 0.8
  // Tick ONLY while actively animating; idle, muted, laliaPaused, and settled acting use 0% CPU.
  readonly property bool needsAnimLoop: !reducedMotion && (
    (root.running && (root.hearing || root.isWorking || root.isStarting || root.isConfirming)) ||
    root.cursorVisible ||
    root.hasCoolingGlyphs ||
    root.isGliding
  )

  // Custom Brontes ghost cursor state (glides independently without moving the user's real OS pointer).
  property bool cursorVisible: false
  property real cursorOpacity: 0.0
  property real curX: 1920.0
  property real curY: 160.0
  property real startX: 1920.0
  property real startY: 160.0
  property real ctrlX: 1920.0
  property real ctrlY: 160.0
  property real targetX: 1920.0
  property real targetY: 160.0
  property real glideProgress: 1.0
  property real glideDuration: 0.24
  property real rippleProgress: 1.0
  property real cursorIdleSec: 99.0
  property string cursorLabel: ""
  property bool cursorWasInitialized: false

  Commons.Translations {
    id: strings
    directory: Qt.resolvedUrl("i18n")
  }

  function sanitizeText(raw, limit) {
    var clean = String(raw || "").replace(/[<>]/g, "").replace(/\s+/g, " ").trim()
    return clean.length > limit ? clean.slice(0, limit) : clean
  }

  function formatElapsed(sec) {
    var s = Math.max(0, Math.floor(sec))
    var mm = Math.floor(s / 60)
    var ss = s % 60
    return (mm < 10 ? "0" : "") + mm + ":" + (ss < 10 ? "0" : "") + ss
  }

  function combinedSpeechTape() {
    if (tapeHistory !== "" && liveSegment !== "") return tapeHistory + " · " + liveSegment
    if (liveSegment !== "") return liveSegment
    return tapeHistory
  }

  function computeDisplayText() {
    if (isMuted || isPausedLalia || isIdleAwake) return ""
    if (isConfirming) return strings.t("confirm.prompt").arg(pendingText)
    if (isStarting) return strings.t("phase.starting")
    if (hearing) {
      var tape = combinedSpeechTape()
      return tape !== "" ? tape : transcriptText
    }
    if (isWorking) {
      var workTape = combinedSpeechTape()
      if (workTape !== "") return workTape
      if (transcriptText !== "") return transcriptText
      return lastActionText !== "" ? lastActionText : strings.t("phase.acting")
    }
    if (isActing && lastActionText !== "") return lastActionText
    if (transcriptText !== "") return transcriptText
    return ""
  }

  function accentColor() {
    if (isMuted || isConfirming) return brandAmber
    if (isPausedLalia || isIdleAwake) return brandMarble
    if (isActing) return actionOk === false ? brandAmber : brandMint
    return brandEmber
  }

  function bustSource() {
    if (isMuted || isPausedLalia) return Qt.resolvedUrl("assets/brontes-l3-muted.png")
    if (isConfirming || (isActing && actionOk === false)) return Qt.resolvedUrl("assets/brontes-l3-amber.png")
    if (isActing) return Qt.resolvedUrl("assets/brontes-l3-mint.png")
    if (isWorking || isStarting) return Qt.resolvedUrl("assets/brontes-l3-thinking.png")
    if (hearing) return Qt.resolvedUrl("assets/brontes-l3-ember.png")
    return Qt.resolvedUrl("assets/brontes-l3-marble.png")
  }

  function chinText() {
    if (isMuted || isPausedLalia || isConfirming) return ""
    if (isActing) {
      if (actionOk === false) return ""
      return sttMs > 0 ? (Commons.I18n.formatNumber(sttMs) + "ms") : ""
    }
    if (hearing || isWorking || isStarting) return formatElapsed(elapsedSec)
    return ""
  }

  function firstWord(s) {
    var sp = s.indexOf(" ")
    return (sp > 0 ? s.slice(0, sp) : s).toLowerCase()
  }

  function updateSpeechTape(nextTranscript) {
    if (nextTranscript === "") return
    if (liveSegment === "") {
      liveSegment = nextTranscript
      return
    }
    var a = liveSegment.toLowerCase()
    var b = nextTranscript.toLowerCase()
    var sharesPrefix = (a.indexOf(b) === 0) || (b.indexOf(a) === 0) || (firstWord(a) === firstWord(b) && firstWord(a).length >= 3)
    if (sharesPrefix) {
      // Same utterance revising or extending its live right tail.
      liveSegment = nextTranscript
    } else {
      // New utterance while user keeps speaking: commit previous segment to tape so nothing gets overwritten!
      var joined = tapeHistory !== "" ? (tapeHistory + " · " + liveSegment) : liveSegment
      tapeHistory = joined.length > 220 ? joined.slice(joined.length - 220) : joined
      liveSegment = nextTranscript
    }
  }

  function syncTextStream(nextTxt) {
    var now = Date.now()
    if (nextTxt === "") {
      targetText = ""
      revealedChars = 0
      charAccum = 0.0
      charBornMs = []
      maxUtteranceWidth = minPillWidth
      targetPillWidth = minPillWidth
      measuredTextW = 0.0
      visualTextW = 0.0
      if (reducedMotion) pillWidth = minPillWidth
      return
    }
    // Keep only the newest 160 chars for rendering so infinite streams stay O(1) fast.
    var bounded = nextTxt.length > 160 ? nextTxt.slice(nextTxt.length - 160) : nextTxt
    if (bounded !== targetText) {
      var common = 0
      var lim = Math.min(targetText.length, bounded.length)
      while (common < lim && targetText.charAt(common) === bounded.charAt(common)) {
        common++
      }
      var nextBorn = []
      for (var i = 0; i < bounded.length; i++) {
        if (i < common && i < charBornMs.length) {
          nextBorn.push(charBornMs[i])
        } else {
          nextBorn.push(now)
        }
      }
      targetText = bounded
      charBornMs = nextBorn
      if (reducedMotion || !hearing) {
        revealedChars = bounded.length
      } else {
        revealedChars = Math.min(bounded.length, Math.max(common, revealedChars))
      }
      surfaceEnergy = Math.min(1.0, surfaceEnergy + 0.32)
    }
    var visibleLen = hearing ? Math.max(1, revealedChars) : targetText.length
    var estTextW = visibleLen * 5.6
    var wanted = Math.max(minPillWidth, Math.min(maxPillWidth, estTextW + pillPadX + 10))
    if (hearing) {
      maxUtteranceWidth = Math.max(maxUtteranceWidth, wanted)
      targetPillWidth = maxUtteranceWidth
    } else {
      maxUtteranceWidth = wanted
      targetPillWidth = wanted
    }
    if (reducedMotion) {
      pillWidth = targetPillWidth
      velPillWidth = 0.0
    }
  }

  function requestRepaintAll() {
    paintSeq += 1
  }

  function applyStatus(rawLine) {
    var txt = String(rawLine || "").trim()
    if (txt === "") return
    var parsed
    try { parsed = JSON.parse(txt) } catch (e) { return }
    if (!parsed || typeof parsed !== "object") return

    var prevHearing = hearing
    var prevWorking = isWorking
    running = !!parsed.running
    alwaysAwake = parsed.alwaysAwake !== undefined ? !!parsed.alwaysAwake : true
    divePhase = sanitizeText(parsed.phase || (running ? "awake" : "off"), 24)
    audioLevel = Math.max(0.0, Math.min(1.0, Number(parsed.level) || 0.0))
    hearing = !!parsed.hearing
    laliaPaused = !!parsed.laliaPaused
    muted = !!parsed.muted || divePhase === "muted"
    transcriptText = sanitizeText(parsed.transcript || "", 90)
    lastActionText = sanitizeText(parsed.lastAction || "", 64)
    actionOk = parsed.actionOk === undefined ? null : parsed.actionOk
    sttMs = Math.max(0, Math.min(60000, Number(parsed.sttMs) || 0))
    pendingText = sanitizeText(parsed.pendingText || "", 64)

    if (isMuted || isPausedLalia || isIdleAwake) {
      tapeHistory = ""
      liveSegment = ""
    } else if (hearing && transcriptText !== "") {
      updateSpeechTape(transcriptText)
    }

    var nowActiveSpeech = hearing || isWorking || isStarting
    if (hearing && !prevHearing && !prevWorking) {
      speechStartedMs = Date.now()
      elapsedSec = 0
      if (tapeHistory === "") {
        maxUtteranceWidth = minPillWidth
        revealedChars = 0
        charAccum = 0.0
        charBornMs = []
        visualTextW = 0.0
      }
    } else if (!nowActiveSpeech && wasHearingOrWorking) {
      if (!isActing && !isConfirming) {
        elapsedSec = 0
      }
    }
    wasHearingOrWorking = nowActiveSpeech

    syncTextStream(computeDisplayText())
    requestRepaintAll()
  }

  function runCtl(args) {
    if (actionProc.running) return
    actionProc.command = ["env", "--", "brontes-dive-ctl"].concat(args)
    actionProc.running = true
  }

  function applyCursorEvent(rawLine) {
    var txt = String(rawLine || "").trim()
    if (txt === "") return
    var parsed
    try { parsed = JSON.parse(txt) } catch (e) { return }
    if (!parsed || typeof parsed !== "object") return
    var nx = Number(parsed.x)
    var ny = Number(parsed.y)
    if (isNaN(nx) || isNaN(ny)) return
    if (!cursorWasInitialized || cursorIdleSec > 3.5) {
      startX = 1920.0
      startY = 120.0
      curX = startX
      curY = startY
      cursorWasInitialized = true
    } else {
      startX = curX
      startY = curY
    }
    targetX = nx
    targetY = ny
    var dx = targetX - startX
    var dy = targetY - startY
    var dist = Math.sqrt(dx * dx + dy * dy)
    var perpX = dist > 1 ? (-dy / dist) : 0
    var perpY = dist > 1 ? (dx / dist) : 0
    var arc = Math.min(48.0, dist * 0.06) * (dx >= 0 ? 1.0 : -1.0)
    ctrlX = (startX + targetX) * 0.5 + perpX * arc
    ctrlY = (startY + targetY) * 0.5 + perpY * arc
    glideDuration = Math.max(0.14, Math.min(0.45, (Number(parsed.durationMs) || 240) / 1000.0))
    glideProgress = reducedMotion ? 1.0 : 0.0
    rippleProgress = reducedMotion ? 1.0 : 0.0
    if (reducedMotion) {
      curX = targetX
      curY = targetY
    }
    cursorLabel = sanitizeText(parsed.label || "", 26)
    cursorVisible = true
    cursorOpacity = 1.0
    cursorIdleSec = 0.0
    requestRepaintAll()
  }

  onReducedMotionChanged: {
    syncTextStream(computeDisplayText())
    requestRepaintAll()
  }

  Process {
    id: watchProc
    command: ["env", "--", "brontes-dive-ctl", "watch"]
    running: true
    stdout: SplitParser {
      onRead: function(line) { root.applyStatus(line) }
    }
  }

  Timer {
    interval: 2000
    repeat: true
    running: !watchProc.running
    onTriggered: watchProc.running = true
  }

  Process {
    id: actionProc
    stdout: StdioCollector {
      onStreamFinished: root.applyStatus(this.text)
    }
  }

  Process {
    id: cursorWatchProc
    command: ["env", "--", "brontes-dive-ctl", "cursor-watch"]
    running: true
    stdout: SplitParser {
      onRead: function(line) { root.applyCursorEvent(line) }
    }
  }

  Timer {
    interval: 2500
    repeat: true
    running: !cursorWatchProc.running
    onTriggered: cursorWatchProc.running = true
  }

  // 1-second timer keeps the chin elapsed clock accurate even under reduced motion.
  Timer {
    id: reducedClockTimer
    interval: 1000
    repeat: true
    running: root.running && root.reducedMotion && (root.hearing || root.isWorking || root.isStarting)
    onTriggered: {
      if (root.speechStartedMs > 0) {
        root.elapsedSec = Math.max(0, Math.floor((Date.now() - root.speechStartedMs) / 1000))
      } else {
        root.elapsedSec += 1
      }
      root.requestRepaintAll()
    }
  }

  // 30 fps animation ticker (only runs while actively hearing/thinking/confirming/gliding).
  Timer {
    id: frameTimer
    interval: 33
    repeat: true
    running: root.needsAnimLoop
    onRunningChanged: {
      if (running) root.lastTickMs = Date.now()
    }
    onTriggered: {
      var now = Date.now()
      var dt = root.lastTickMs > 0 ? Math.min(0.06, Math.max(0.008, (now - root.lastTickMs) / 1000.0)) : 0.033
      root.lastTickMs = now
      root.animTime += dt
      root.processingArc = (root.processingArc + dt * 5.2) % (Math.PI * 2)

      // Update elapsed seconds while speaking or processing.
      if ((root.hearing || root.isWorking || root.isStarting) && root.speechStartedMs > 0) {
        root.elapsedSec = Math.max(0, Math.floor((now - root.speechStartedMs) / 1000))
      }

      // Advance glyph-by-glyph reveal while hearing (~46 chars/sec).
      if (root.hearing && root.revealedChars < root.targetText.length) {
        root.charAccum += dt * 46.0
        var step = Math.floor(root.charAccum)
        if (step > 0) {
          root.charAccum -= step
          var prevRev = root.revealedChars
          root.revealedChars = Math.min(root.targetText.length, root.revealedChars + step)
          for (var c = prevRev; c < root.revealedChars; c++) {
            root.charBornMs[c] = now
          }
          root.surfaceEnergy = Math.min(1.0, root.surfaceEnergy + 0.28)
          var wanted = Math.max(root.minPillWidth, Math.min(root.maxPillWidth, root.revealedChars * 5.6 + root.pillPadX + 10))
          root.maxUtteranceWidth = Math.max(root.maxUtteranceWidth, wanted)
          root.targetPillWidth = root.maxUtteranceWidth
        }
      }

      // Smooth spring-damped capsule width + smooth right-to-left ticker pull.
      var force = (root.targetPillWidth - root.pillWidth) * 130.0
      var damp = root.velPillWidth * 15.5
      root.velPillWidth += (force - damp) * dt
      root.pillWidth = Math.max(root.minPillWidth, Math.min(root.maxPillWidth, root.pillWidth + root.velPillWidth * dt))

      var pullK = 1.0 - Math.exp(-dt * 18.0)
      root.visualTextW += (root.measuredTextW - root.visualTextW) * pullK

      // Surface energy decay for G2 right-edge mercury flex.
      var floorE = root.hearing ? 0.34 : (root.isWorking ? 0.38 : 0.0)
      root.surfaceEnergy = Math.max(floorE, root.surfaceEnergy - dt * 1.15)

      // Update custom Brontes ghost cursor minimum-jerk Bezier glide & 3-ring click ripple.
      if (root.cursorVisible) {
        if (root.glideProgress < 1.0) {
          root.glideProgress = Math.min(1.0, root.glideProgress + dt / root.glideDuration)
          var t = root.glideProgress
          var s = t * t * t * (10.0 + t * (-15.0 + 6.0 * t))
          var u = 1.0 - s
          root.curX = u * u * root.startX + 2.0 * u * s * root.ctrlX + s * s * root.targetX
          root.curY = u * u * root.startY + 2.0 * u * s * root.ctrlY + s * s * root.targetY
        } else {
          root.curX = root.targetX
          root.curY = root.targetY
          if (root.rippleProgress < 1.0) {
            root.rippleProgress = Math.min(1.0, root.rippleProgress + dt / 0.460)
          }
          root.cursorIdleSec += dt
          if (root.cursorIdleSec > 2.2) {
            root.cursorOpacity = Math.max(0.0, root.cursorOpacity - dt * 3.5)
            if (root.cursorOpacity <= 0.01) {
              root.cursorVisible = false
            }
          }
        }
      }

      // Smooth audio level & 11-band acoustic bars driving the 24 radial medallion rays.
      var target = (root.isQuiet || root.isIdleAwake) ? 0.0 : Math.max(0.0, Math.min(1.0, root.audioLevel))
      var k = target > root.smoothLevel ? 0.42 : 0.18
      root.smoothLevel = root.smoothLevel + (target - root.smoothLevel) * k

      var next = []
      var count = 11
      var mid = (count - 1) / 2.0
      for (var i = 0; i < count; i++) {
        var dist = Math.abs(i - mid) / mid
        var env = Math.max(0.28, 1.0 - dist * dist * 0.65)
        var goal = 0.14
        if (root.isQuiet || root.isIdleAwake) {
          goal = 0.12
        } else if (root.hearing || root.smoothLevel > 0.04) {
          var wave = 0.5 + 0.5 * Math.sin(root.animTime * 11.5 - i * 0.85)
          var harm = 0.5 + 0.5 * Math.cos(root.animTime * 7.2 - i * 1.10)
          goal = 0.16 + env * Math.min(0.84, root.smoothLevel * (0.65 + 0.55 * wave * harm) + 0.14 * wave)
        } else if (root.isWorking || root.isStarting) {
          var comet = Math.exp(-Math.pow(((root.animTime * 9.0) % count) - i, 2) / 3.0)
          goal = 0.16 + 0.68 * comet * env
        } else if (root.isConfirming) {
          var pulse = 0.5 + 0.5 * Math.sin(root.animTime * 4.8 - i * 0.5)
          goal = 0.20 + 0.38 * pulse * env
        } else if (root.isActing) {
          goal = 0.24
        }
        var cur = root.barHeights[i] || 0.15
        var rk = goal > cur ? 0.44 : 0.22
        next.push(cur + (goal - cur) * rk)
      }
      root.barHeights = next
      root.requestRepaintAll()
    }
  }

  Variants {
    model: Quickshell.screens
    delegate: PanelWindow {
      id: island
      required property var modelData
      screen: modelData

      visible: root.running || overlayStack.opacity > 0.01
      anchors { top: true; left: true; right: true }
      margins { top: Style.space(28) }
      implicitHeight: Style.space(226)
      color: "transparent"
      WlrLayershell.namespace: "pickforge-brontes-dive"
      WlrLayershell.layer: WlrLayer.Overlay
      WlrLayershell.keyboardFocus: WlrKeyboardFocus.None
      exclusionMode: ExclusionMode.Ignore
      mask: Region {
        item: root.running ? statueAltar : null
        Region { item: root.showStrip ? toastStrip : null }
        Region { item: root.isConfirming ? confirmBar : null }
      }

      Connections {
        target: root
        function onPaintSeqChanged() {
          if (island.visible) {
            medallionCanvas.requestPaint()
            if (root.showChinChip) chinCanvas.requestPaint()
            if (root.showStrip || toastStrip.opacity > 0.01) glassCanvas.requestPaint()
          }
        }
      }

      Item {
        id: overlayStack
        anchors.top: parent.top
        anchors.topMargin: Style.space(6)
        anchors.horizontalCenter: parent.horizontalCenter
        width: Math.max(Style.space(148), toastStrip.width + 64)
        height: Style.space(212)
        opacity: root.running ? 1.0 : 0.0
        scale: root.running ? 1.0 : 0.95
        y: root.running ? 0 : -Style.space(8)

        Behavior on opacity {
          NumberAnimation { duration: Style.duration(root.running ? 180 : 120); easing.type: Easing.OutCubic }
        }
        Behavior on scale {
          NumberAnimation { duration: Style.duration(180); easing.type: Easing.Bezier; easing.bezierCurve: Style.easeOut }
        }
        Behavior on y {
          NumberAnimation { duration: Style.duration(180); easing.type: Easing.Bezier; easing.bezierCurve: Style.easeOut }
        }

        // L3 RADIAL MEDALLION: locked in X & Y at top-center.
        Item {
          id: statueAltar
          anchors.top: parent.top
          anchors.horizontalCenter: parent.horizontalCenter
          width: Style.space(146)
          height: Style.space(94)

          HoverHandler { id: altarHover }

          Item {
            id: statueCore
            anchors.top: parent.top
            anchors.horizontalCenter: parent.horizontalCenter
            width: Style.space(86)
            height: Style.space(86)
            scale: statueArea.pressed ? 0.94 : (statueArea.containsMouse ? 1.03 : 1.0)
            Behavior on scale { NumberAnimation { duration: Style.duration(130); easing.type: Easing.OutCubic } }

            Canvas {
              id: medallionCanvas
              anchors.fill: parent
              onPaint: {
                var ctx = getContext("2d")
                ctx.clearRect(0, 0, width, height)
                var cx = width / 2
                var cy = height / 2
                var r = root.medallionR
                var c = root.accentColor()
                var cr = Math.round(c.r * 255)
                var cg = Math.round(c.g * 255)
                var cb = Math.round(c.b * 255)

                // 1. 24 radial acoustic bars batched into 3 alpha buckets (3 strokes instead of 24).
                var showRays = !root.isIdleAwake && !root.isQuiet
                if (showRays) {
                  var rayCount = 24
                  var baseR = r + 3.0
                  var bars = root.barHeights
                  ctx.lineWidth = 2.0
                  ctx.lineCap = "round"

                  if (root.reducedMotion || root.isActing) {
                    var fixedLen = root.reducedMotion ? 3.2 : 3.8
                    ctx.beginPath()
                    for (var i = 0; i < rayCount; i++) {
                      var aF = (i / rayCount) * Math.PI * 2 - Math.PI / 2
                      var ca = Math.cos(aF)
                      var sa = Math.sin(aF)
                      ctx.moveTo(cx + ca * baseR, cy + sa * baseR)
                      ctx.lineTo(cx + ca * (baseR + fixedLen), cy + sa * (baseR + fixedLen))
                    }
                    ctx.strokeStyle = "rgba(" + cr + "," + cg + "," + cb + "," + (root.reducedMotion ? "0.42" : "0.62") + ")"
                    ctx.stroke()
                  } else {
                    var bucketAlphas = [0.42, 0.68, 0.92]
                    for (var bk = 0; bk < 3; bk++) {
                      ctx.beginPath()
                      var hasSeg = false
                      for (var j = 0; j < rayCount; j++) {
                        var b = bars[j % bars.length] || 0.15
                        var tier = b < 0.34 ? 0 : (b < 0.62 ? 1 : 2)
                        if (tier !== bk) continue
                        var ang = (j / rayCount) * Math.PI * 2 - Math.PI / 2
                        var len = 2.4 + b * 9.5
                        var cA = Math.cos(ang)
                        var sA = Math.sin(ang)
                        ctx.moveTo(cx + cA * baseR, cy + sA * baseR)
                        ctx.lineTo(cx + cA * (baseR + len), cy + sA * (baseR + len))
                        hasSeg = true
                      }
                      if (hasSeg) {
                        ctx.strokeStyle = "rgba(" + cr + "," + cg + "," + cb + "," + bucketAlphas[bk] + ")"
                        ctx.stroke()
                      }
                    }
                  }
                }

                // 2. Dark Liquid Glass medallion disc.
                var disc = ctx.createRadialGradient(cx - 4, cy - 6, 2, cx, cy, r)
                disc.addColorStop(0.0, "rgba(44,44,56,0.88)")
                disc.addColorStop(0.80, "rgba(16,16,22,0.94)")
                disc.addColorStop(1.0, "rgba(12,12,16,0.96)")
                ctx.fillStyle = disc
                ctx.beginPath()
                ctx.arc(cx, cy, r, 0, Math.PI * 2)
                ctx.fill()

                // 3. Subtle top glass specular highlight inside disc.
                ctx.save()
                ctx.beginPath()
                ctx.arc(cx, cy, r - 1, 0, Math.PI * 2)
                ctx.clip()
                var sheen = ctx.createLinearGradient(cx, cy - r, cx, cy)
                sheen.addColorStop(0.0, "rgba(255,255,255,0.18)")
                sheen.addColorStop(0.55, "rgba(255,255,255,0.03)")
                sheen.addColorStop(1.0, "rgba(255,255,255,0.0)")
                ctx.fillStyle = sheen
                ctx.fillRect(cx - r, cy - r, r * 2, r)
                ctx.restore()

                // 4. Orbital glass rim (dashed Amber when muted, calm Marble when idle/lalia).
                ctx.save()
                if (root.isMuted) ctx.setLineDash([4, 4])
                ctx.beginPath()
                ctx.arc(cx, cy, r - 0.75, 0, Math.PI * 2)
                var rimAlpha = root.isMuted ? 0.72 : ((root.isIdleAwake || root.isPausedLalia) ? 0.34 : 0.84)
                ctx.strokeStyle = "rgba(" + cr + "," + cg + "," + cb + "," + rimAlpha + ")"
                ctx.lineWidth = 1.5
                ctx.stroke()
                ctx.restore()

                // 5. Rotating comet arc while thinking or starting.
                if ((root.isWorking || root.isStarting) && !root.reducedMotion) {
                  var a0 = root.processingArc
                  ctx.beginPath()
                  ctx.arc(cx, cy, r - 0.75, a0, a0 + Math.PI * 0.85)
                  ctx.strokeStyle = "rgba(" + cr + "," + cg + "," + cb + ",0.98)"
                  ctx.lineWidth = 2.4
                  ctx.lineCap = "round"
                  ctx.stroke()
                }
              }
            }

            // Crisp 1-bit Bayer 4x4 Brontes bust clipped cleanly inside the glass medallion.
            Item {
              anchors.centerIn: parent
              width: root.medallionR * 2 - 4
              height: root.medallionR * 2 - 4
              clip: true

              Image {
                anchors.centerIn: parent
                anchors.verticalCenterOffset: {
                  if (root.reducedMotion || root.isQuiet || root.isIdleAwake) return 1
                  if (root.hearing) return -0.8 - root.smoothLevel * 2.0
                  return 1 + Math.sin(root.animTime * 2.0) * 0.8
                }
                width: 40
                height: 40
                fillMode: Image.PreserveAspectFit
                smooth: false
                mipmap: false
                opacity: root.isQuiet ? 0.56 : 0.98
                source: root.bustSource()
                Behavior on opacity { NumberAnimation { duration: Style.duration(160) } }
              }
            }

            // Single L3 chin micro-chip (hidden in idle per approved B1; zero redundant words).
            Item {
              id: chinChip
              anchors.horizontalCenter: parent.horizontalCenter
              anchors.bottom: parent.bottom
              anchors.bottomMargin: Style.space(5)
              readonly property bool hasIcon: root.isMuted || root.isPausedLalia || root.isConfirming || root.isWorking || root.isStarting || root.isActing
              readonly property string labelStr: root.chinText()
              readonly property int targetChipW: {
                if (labelStr === "") return 26
                var base = hasIcon ? 24 : 16
                return Math.max(38, base + labelStr.length * 6)
              }
              width: targetChipW
              height: 19
              opacity: root.showChinChip ? 1.0 : 0.0
              scale: root.showChinChip ? 1.0 : 0.88
              visible: opacity > 0.01
              Behavior on opacity { NumberAnimation { duration: Style.duration(160); easing.type: Easing.OutCubic } }
              Behavior on scale { NumberAnimation { duration: Style.duration(160); easing.type: Easing.Bezier; easing.bezierCurve: Style.easeOut } }

              Canvas {
                id: chinCanvas
                anchors.fill: parent
                onPaint: {
                  var ctx = getContext("2d")
                  ctx.reset()
                  var w = width
                  var h = height
                  var r = h / 2
                  var c = root.accentColor()
                  var rgba = function(col, a) {
                    return "rgba(" + Math.round(col.r * 255) + "," + Math.round(col.g * 255) + "," + Math.round(col.b * 255) + "," + a + ")"
                  }

                  ctx.beginPath()
                  ctx.arc(w - r, r, r - 0.5, -Math.PI / 2, Math.PI / 2)
                  ctx.arc(r, r, r - 0.5, Math.PI / 2, Math.PI * 1.5)
                  ctx.closePath()
                  ctx.fillStyle = (root.isMuted || root.isConfirming || (root.isActing && root.actionOk === false))
                    ? "rgba(42,30,12,0.95)"
                    : "rgba(16,16,22,0.94)"
                  ctx.fill()
                  ctx.strokeStyle = rgba(c, root.isPausedLalia ? 0.24 : 0.56)
                  ctx.lineWidth = 1.0
                  ctx.stroke()

                  var hasTxt = chinChip.labelStr !== ""
                  var ix = hasTxt ? 10.5 : (w / 2)
                  var cy = h / 2

                  if (root.isWorking || root.isStarting) {
                    var a0 = root.reducedMotion ? 0.0 : root.processingArc
                    ctx.beginPath()
                    ctx.arc(ix, cy, 4.0, a0, a0 + Math.PI * 1.25)
                    ctx.strokeStyle = rgba(c, 0.96)
                    ctx.lineWidth = 1.5
                    ctx.lineCap = "round"
                    ctx.stroke()
                  } else if (root.isActing && root.actionOk !== false) {
                    ctx.beginPath()
                    ctx.moveTo(ix - 3.2, cy + 0.3)
                    ctx.lineTo(ix - 0.8, cy + 2.8)
                    ctx.lineTo(ix + 3.6, cy - 2.6)
                    ctx.strokeStyle = rgba(root.brandMint, 0.98)
                    ctx.lineWidth = 1.7
                    ctx.lineCap = "round"
                    ctx.lineJoin = "round"
                    ctx.stroke()
                  } else if (root.isConfirming || (root.isActing && root.actionOk === false)) {
                    ctx.beginPath()
                    ctx.moveTo(ix, cy - 3.8)
                    ctx.lineTo(ix, cy + 0.6)
                    ctx.strokeStyle = rgba(root.brandAmber, 0.98)
                    ctx.lineWidth = 1.7
                    ctx.lineCap = "round"
                    ctx.stroke()
                    ctx.beginPath()
                    ctx.arc(ix, cy + 3.2, 0.95, 0, Math.PI * 2)
                    ctx.fillStyle = rgba(root.brandAmber, 0.98)
                    ctx.fill()
                  } else if (root.isMuted) {
                    ctx.strokeStyle = rgba(root.brandAmber, 0.96)
                    ctx.lineWidth = 1.35
                    ctx.lineCap = "round"
                    ctx.beginPath()
                    ctx.roundedRect(ix - 2.0, cy - 4.4, 4.0, 5.6, 2.0, 2.0)
                    ctx.stroke()
                    ctx.beginPath()
                    ctx.arc(ix, cy - 0.8, 3.6, 0.25, Math.PI - 0.25)
                    ctx.stroke()
                    ctx.beginPath()
                    ctx.moveTo(ix - 4.2, cy - 4.2)
                    ctx.lineTo(ix + 4.2, cy + 4.2)
                    ctx.stroke()
                  } else if (root.isPausedLalia) {
                    ctx.strokeStyle = rgba(root.brandMuted, 0.92)
                    ctx.lineWidth = 1.25
                    ctx.beginPath()
                    ctx.roundedRect(ix - 3.4, cy - 4.4, 6.8, 8.8, 1.5, 1.5)
                    ctx.stroke()
                    ctx.beginPath()
                    ctx.arc(ix + 2.2, cy + 3.0, 1.3, 0, Math.PI * 2)
                    ctx.fillStyle = rgba(root.brandEmber, 0.90)
                    ctx.fill()
                  }
                }
              }

              Text {
                visible: chinChip.labelStr !== ""
                anchors.verticalCenter: parent.verticalCenter
                anchors.left: parent.left
                anchors.leftMargin: chinChip.hasIcon ? 18 : 0
                anchors.right: parent.right
                horizontalAlignment: chinChip.hasIcon ? Text.AlignLeft : Text.AlignHCenter
                textFormat: Text.PlainText
                text: chinChip.labelStr
                color: (root.isActing && root.actionOk !== false) ? root.brandMint : root.brandInk
                font.family: "Geist"
                font.features: ({ "tnum": 1 })
                font.pixelSize: 10
                font.weight: Font.Medium
              }
            }

            MouseArea {
              id: statueArea
              anchors.fill: parent
              hoverEnabled: true
              cursorShape: Qt.PointingHandCursor
              onClicked: root.runCtl(["toggle-mute"])
            }
          }

          // Subtle close button revealed ONLY on hover to the right (never shifts the statue).
          Rectangle {
            anchors.verticalCenter: statueCore.verticalCenter
            anchors.left: statueCore.right
            anchors.leftMargin: Style.space(2)
            width: Style.space(22)
            height: Style.space(22)
            radius: width / 2
            opacity: altarHover.hovered ? 1.0 : 0.0
            scale: altarHover.hovered ? (offArea.pressed ? 0.90 : 1.0) : 0.84
            visible: opacity > 0.01
            color: offArea.containsMouse ? Qt.rgba(root.brandEmber.r, root.brandEmber.g, root.brandEmber.b, 0.28) : "#E016161C"
            border.width: 1
            border.color: offArea.containsMouse ? Qt.rgba(root.brandEmber.r, root.brandEmber.g, root.brandEmber.b, 0.62) : Qt.rgba(1, 1, 1, 0.14)
            Behavior on opacity { NumberAnimation { duration: Style.duration(140) } }
            Behavior on scale { NumberAnimation { duration: Style.duration(140); easing.type: Easing.OutCubic } }

            Text {
              anchors.centerIn: parent
              textFormat: Text.PlainText
              text: "󰅖"
              color: offArea.containsMouse ? root.brandInk : root.brandMuted
              font.family: Style.font.family
              font.pixelSize: Style.font.bodySmall - 1
            }
            MouseArea {
              id: offArea
              anchors.fill: parent
              hoverEnabled: true
              cursorShape: Qt.PointingHandCursor
              onClicked: root.runCtl(["stop"])
            }
          }
        }

        // 100% PURE LIQUID GLASS TEXT RIBBON:
        // Analytical right-cap G2 mercury curve (zero SDF raymarch, 2-pass rim stroke)
        // + infinite right-to-left continuous ticker emerging out of the flexing orange right edge.
        Item {
          id: toastStrip
          anchors.top: statueAltar.bottom
          anchors.topMargin: Style.space(4)
          anchors.horizontalCenter: parent.horizontalCenter
          width: Math.round(root.pillWidth)
          height: root.pillHeight
          opacity: root.showStrip ? 1.0 : 0.0
          scale: root.showStrip ? 1.0 : 0.95
          visible: opacity > 0.01

          Behavior on opacity {
            NumberAnimation { duration: Style.duration(root.showStrip ? 170 : 140); easing.type: Easing.OutCubic }
          }
          Behavior on scale {
            NumberAnimation { duration: Style.duration(170); easing.type: Easing.Bezier; easing.bezierCurve: Style.easeOut }
          }

          Canvas {
            id: glassCanvas
            anchors.centerIn: parent
            // Fixed backing buffer prevents QImage/GPU texture reallocation on every spring-width step!
            width: root.maxPillWidth + 44
            height: root.pillHeight + 36
            property string cachedStr: ""
            property real cachedWidth: 0.0

            // Analytical closed contour: rock-solid straight left/center + 16-sample right G2 mercury cap.
            function traceAnalyticalContour(ctx, bx, by, bw, bh, r, energy, t) {
              var cy = by + bh * 0.5
              var rcx = bx + bw - r
              ctx.beginPath()
              if (energy <= 0.005) {
                ctx.arc(bx + r, cy, r, Math.PI * 0.5, Math.PI * 1.5)
                ctx.arc(rcx, cy, r, -Math.PI * 0.5, Math.PI * 0.5)
                ctx.closePath()
                return
              }

              // Left semicircle (bottom -> left -> top)
              ctx.arc(bx + r, cy, r, Math.PI * 0.5, Math.PI * 1.5)

              // Top straight edge up to the flex shoulder (u = 0.68)
              var shoulderX = Math.max(bx + r, Math.min(rcx - 2, bx + bw * 0.68))
              ctx.lineTo(shoulderX, by)

              // 16 analytical polar samples along the flexing right mercury cap (-PI/2 .. +PI/2)
              var swell = (1.45 + 0.45 * Math.sin(t * 4.2)) * energy
              var segs = 16
              var capPts = []
              for (var i = 0; i <= segs; i++) {
                var ang = -Math.PI * 0.5 + (i / segs) * Math.PI
                var ripple = Math.sin(ang * 2.0 - t * 5.8) * (1.20 * energy)
                // Taper flex smoothly at top/bottom poles so join at shoulder is G2-smooth
                var poleMask = Math.sin((i / segs) * Math.PI)
                var poleSmooth = poleMask * poleMask * (3.0 - 2.0 * poleMask)
                var disp = (swell + ripple) * (0.28 + 0.72 * poleSmooth)
                var px = rcx + Math.cos(ang) * (r + disp)
                var py = cy + Math.sin(ang) * (r + disp * 0.65)
                capPts.push({ x: px, y: py })
              }
              ctx.quadraticCurveTo((shoulderX + capPts[0].x) * 0.5, by, capPts[0].x, capPts[0].y)
              for (var k = 0; k < segs; k++) {
                var p0 = capPts[k]
                var p1 = capPts[k + 1]
                ctx.quadraticCurveTo(p0.x, p0.y, (p0.x + p1.x) * 0.5, (p0.y + p1.y) * 0.5)
              }
              var lastPt = capPts[segs]
              ctx.quadraticCurveTo(lastPt.x, lastPt.y, (lastPt.x + shoulderX) * 0.5, by + bh)
              ctx.lineTo(bx + r, by + bh)
              ctx.closePath()
            }

            onPaint: {
              var ctx = getContext("2d")
              ctx.clearRect(0, 0, width, height)
              var bw = toastStrip.width
              var bh = toastStrip.height
              if (bw < 24 || bh < 16) return
              var bx = (width - bw) * 0.5
              var by = (height - bh) * 0.5

              var r = Math.min(19.0, bh / 2.0)
              var cy = by + bh * 0.5
              var c = root.accentColor()
              var cr = Math.round(c.r * 255)
              var cg = Math.round(c.g * 255)
              var cb = Math.round(c.b * 255)
              var activeEnergy = root.reducedMotion ? 0.0 : (
                root.hearing ? root.surfaceEnergy : (root.isWorking || root.isStarting ? 0.38 : 0.0)
              )

              // 1. Dark translucent Liquid Glass body.
              traceAnalyticalContour(ctx, bx, by, bw, bh, r, activeEnergy, root.animTime)
              var body = ctx.createLinearGradient(bx, by, bx, by + bh)
              body.addColorStop(0.0, "rgba(38,38,48,0.84)")
              body.addColorStop(0.45, "rgba(18,18,24,0.90)")
              body.addColorStop(1.0, "rgba(12,12,17,0.94)")
              ctx.fillStyle = body
              ctx.fill()

              // 2. Clipped top specular sheen + right refraction + infinite right-to-left text stream.
              ctx.save()
              traceAnalyticalContour(ctx, bx, by, bw, bh, r, activeEnergy, root.animTime)
              ctx.clip()

              var sheen = ctx.createLinearGradient(bx, by - 1, bx, by + bh * 0.44)
              sheen.addColorStop(0.0, "rgba(255,255,255,0.20)")
              sheen.addColorStop(0.40, "rgba(255,255,255,0.04)")
              sheen.addColorStop(1.0, "rgba(255,255,255,0.0)")
              ctx.fillStyle = sheen
              ctx.fillRect(bx - 4, by - 4, bw + 14, bh * 0.50)

              var refr = ctx.createRadialGradient(bx + bw, cy, 1, bx + bw - 6, cy, 34)
              var refrA = 0.20 * (0.35 + 0.65 * Math.max(0.25, activeEnergy))
              refr.addColorStop(0.0, "rgba(" + cr + "," + cg + "," + cb + "," + refrA.toFixed(3) + ")")
              refr.addColorStop(1.0, "rgba(" + cr + "," + cg + "," + cb + ",0)")
              ctx.fillStyle = refr
              ctx.fillRect(bx, by - 6, bw + 14, bh + 12)

              // 3. Batched plain-text rendering: right-anchored infinite right-to-left stream while speaking!
              var fullStr = root.targetText
              var count = root.hearing ? Math.min(fullStr.length, root.revealedChars) : fullStr.length
              var shown = fullStr.slice(0, count)
              ctx.font = "400 13px 'Geist', 'Inter', sans-serif"
              ctx.textBaseline = "middle"

              var innerLeft = bx + 15.0
              var innerRight = bx + bw - 15.0
              var availW = Math.max(20.0, innerRight - innerLeft)
              var caretReserve = root.hearing ? 8.0 : 0.0

              if (shown !== cachedStr) {
                cachedStr = shown
                cachedWidth = shown.length > 0 ? ctx.measureText(shown).width : 0.0
              }
              var fullW = cachedWidth
              root.measuredTextW = fullW
              if (root.reducedMotion || !root.hearing || root.visualTextW <= 0.5) {
                root.visualTextW = fullW
              }

              // Refine capsule width from real Canvas text measurement.
              var measuredTarget = Math.max(root.minPillWidth, Math.min(root.maxPillWidth, Math.ceil(fullW + root.pillPadX + caretReserve + 4)))
              if (root.hearing) {
                if (measuredTarget > root.maxUtteranceWidth || (root.reducedMotion && Math.abs(measuredTarget - root.pillWidth) > 2)) {
                  if (root.reducedMotion) {
                    Qt.callLater(function() {
                      root.maxUtteranceWidth = measuredTarget
                      root.targetPillWidth = measuredTarget
                      root.pillWidth = measuredTarget
                      root.requestRepaintAll()
                    })
                  } else {
                    root.maxUtteranceWidth = measuredTarget
                    root.targetPillWidth = measuredTarget
                  }
                }
              } else if (Math.abs(measuredTarget - root.targetPillWidth) > 2) {
                if (root.reducedMotion) {
                  Qt.callLater(function() {
                    root.targetPillWidth = measuredTarget
                    root.pillWidth = measuredTarget
                    root.requestRepaintAll()
                  })
                } else {
                  root.targetPillWidth = measuredTarget
                }
              }

              // Continuous right-to-left ticker anchor:
              // While hearing/thinking, text is born at the flexing orange right edge and glides left!
              // Static action/confirmation messages stay cleanly centered/left-aligned.
              var rightTipX = innerRight - caretReserve
              var drawW = root.hearing ? root.visualTextW : fullW
              var startX = (root.hearing || root.isWorking)
                ? (rightTipX - drawW)
                : (fullW > availW ? (rightTipX - fullW) : innerLeft)
              var overflowLeft = startX < innerLeft - 1.0

              var nowMs = Date.now()
              var isWarnText = root.isActing && root.actionOk === false
              var baseR = isWarnText ? 245 : 242
              var baseG = isWarnText ? 158 : 242
              var baseB = isWarnText ? 11 : 243

              ctx.save()
              ctx.beginPath()
              ctx.rect(innerLeft - 2, by + 2, availW + 4, bh - 4)
              ctx.clip()

              // Split settled prefix (ONE single fillText!) vs newest cooling tail (only 0..10 chars!).
              var hotStart = shown.length
              if (!root.reducedMotion && root.hearing) {
                for (var hi = shown.length - 1; hi >= 0; hi--) {
                  var bMs = (hi < root.charBornMs.length) ? root.charBornMs[hi] : 0
                  if ((nowMs - bMs) < root.glyphCoolMs) {
                    hotStart = hi
                  } else {
                    break
                  }
                }
              }

              var settledPart = shown.slice(0, hotStart)
              var penX = startX
              if (settledPart.length > 0) {
                ctx.fillStyle = "rgb(" + baseR + "," + baseG + "," + baseB + ")"
                ctx.fillText(settledPart, penX, cy + 0.5)
                penX += ctx.measureText(settledPart).width
              }

              for (var gi = hotStart; gi < shown.length; gi++) {
                var ch = shown.charAt(gi)
                var gw = ctx.measureText(ch).width
                if (penX + gw >= innerLeft - 4 && penX <= innerRight + 6) {
                  var born = (gi < root.charBornMs.length) ? root.charBornMs[gi] : 0
                  var age = nowMs - born
                  var cool = Math.max(0.0, Math.min(1.0, age / root.glyphCoolMs))
                  var e = 1.0 - Math.pow(1.0 - cool, 3)
                  var rCh = Math.round(255 + (baseR - 255) * e)
                  var gCh = Math.round(162 + (baseG - 162) * e)
                  var bCh = Math.round(92 + (baseB - 92) * e)
                  var dxCh = (1.0 - e) * 4.5
                  ctx.fillStyle = "rgba(" + rCh + "," + gCh + "," + bCh + "," + Math.max(0.18, e).toFixed(2) + ")"
                  ctx.fillText(ch, penX + dxCh, cy + 0.5)
                }
                penX += gw
              }

              // Thin 2px Ember caret anchored at the flexing orange right tip while hearing.
              if (root.hearing) {
                var caretAlpha = root.reducedMotion ? 0.92 : (0.5 + 0.5 * Math.sin(root.animTime * 6.8) > 0.25 ? 0.95 : 0.22)
                ctx.fillStyle = "rgba(" + cr + "," + cg + "," + cb + "," + caretAlpha.toFixed(2) + ")"
                ctx.beginPath()
                ctx.roundedRect(Math.min(innerRight - 3, rightTipX + 3.0), cy - 6.5, 2.0, 13.0, 1.0, 1.0)
                ctx.fill()
              }

              // Soft left-edge fade dissolving older words cleanly into the glass.
              if (overflowLeft) {
                var fade = ctx.createLinearGradient(innerLeft - 2, cy, innerLeft + 26, cy)
                fade.addColorStop(0.0, "rgba(18,18,24,0.98)")
                fade.addColorStop(1.0, "rgba(18,18,24,0.0)")
                ctx.fillStyle = fade
                ctx.fillRect(innerLeft - 2, by + 2, 28, bh - 4)
              }
              ctx.restore()
              ctx.restore()

              // 4. 2-pass Fresnel Liquid Glass rim (replaces 100 individual stroke calls!).
              traceAnalyticalContour(ctx, bx, by, bw, bh, r, activeEnergy, root.animTime)
              var baseRim = ctx.createLinearGradient(bx, by, bx, by + bh)
              baseRim.addColorStop(0.0, "rgba(255,255,255,0.28)")
              baseRim.addColorStop(0.55, "rgba(255,255,255,0.14)")
              baseRim.addColorStop(1.0, "rgba(255,255,255,0.11)")
              ctx.strokeStyle = baseRim
              ctx.lineWidth = 1.1
              ctx.stroke()

              var isFullAccent = root.isActing || root.isConfirming
              var accentRim = ctx.createLinearGradient(bx, cy, bx + bw + 4, cy)
              if (isFullAccent) {
                accentRim.addColorStop(0.0, "rgba(" + cr + "," + cg + "," + cb + ",0.52)")
                accentRim.addColorStop(0.72, "rgba(" + cr + "," + cg + "," + cb + ",0.74)")
                accentRim.addColorStop(1.0, "rgba(" + cr + "," + cg + "," + cb + ",0.96)")
              } else {
                var tipA = Math.min(0.98, 0.56 + 0.42 * activeEnergy)
                accentRim.addColorStop(0.0, "rgba(" + cr + "," + cg + "," + cb + ",0.0)")
                accentRim.addColorStop(0.66, "rgba(" + cr + "," + cg + "," + cb + ",0.0)")
                accentRim.addColorStop(0.84, "rgba(" + cr + "," + cg + "," + cb + "," + (tipA * 0.52).toFixed(2) + ")")
                accentRim.addColorStop(1.0, "rgba(" + cr + "," + cg + "," + cb + "," + tipA.toFixed(2) + ")")
              }
              ctx.strokeStyle = accentRim
              ctx.lineWidth = isFullAccent ? 1.55 : (1.35 + activeEnergy * 0.65)
              ctx.stroke()
            }
          }
        }

        // B1 · AÇÃO SOLTA: floating Marble Confirm + Dark Glass Cancel pills below the pure text ribbon.
        Row {
          id: confirmBar
          anchors.top: toastStrip.bottom
          anchors.topMargin: Style.space(8)
          anchors.horizontalCenter: parent.horizontalCenter
          spacing: Style.space(8)
          opacity: root.isConfirming ? 1.0 : 0.0
          scale: root.isConfirming ? 1.0 : 0.95
          visible: opacity > 0.01

          Behavior on opacity {
            NumberAnimation { duration: Style.duration(root.isConfirming ? 180 : 120); easing.type: Easing.OutCubic }
          }
          Behavior on scale {
            NumberAnimation { duration: Style.duration(180); easing.type: Easing.Bezier; easing.bezierCurve: Style.easeOut }
          }

          Rectangle {
            id: confirmPill
            implicitWidth: confirmLbl.implicitWidth + Style.space(26)
            implicitHeight: Style.space(30)
            radius: height / 2
            color: confirmArea.containsMouse ? "#F5F2EC" : root.brandMarble
            scale: confirmArea.pressed ? 0.94 : 1.0
            Behavior on scale { NumberAnimation { duration: Style.duration(140); easing.type: Easing.OutCubic } }

            Text {
              id: confirmLbl
              anchors.centerIn: parent
              textFormat: Text.PlainText
              text: strings.t("action.confirm")
              color: root.brandOnMarble
              font.family: "Geist"
              font.pixelSize: 12
              font.weight: Font.DemiBold
            }
            MouseArea {
              id: confirmArea
              anchors.fill: parent
              hoverEnabled: true
              cursorShape: Qt.PointingHandCursor
              onClicked: root.runCtl(["confirm"])
            }
          }

          Rectangle {
            id: denyPill
            implicitWidth: denyLbl.implicitWidth + Style.space(24)
            implicitHeight: Style.space(30)
            radius: height / 2
            color: denyArea.containsMouse ? "#E8202028" : "#DF16161C"
            border.width: 1
            border.color: denyArea.containsMouse ? Qt.rgba(1, 1, 1, 0.30) : Qt.rgba(1, 1, 1, 0.16)
            scale: denyArea.pressed ? 0.94 : 1.0
            Behavior on scale { NumberAnimation { duration: Style.duration(140); easing.type: Easing.OutCubic } }

            Text {
              id: denyLbl
              anchors.centerIn: parent
              textFormat: Text.PlainText
              text: strings.t("action.deny")
              color: root.brandInk
              font.family: "Geist"
              font.pixelSize: 12
              font.weight: Font.Medium
            }
            MouseArea {
              id: denyArea
              anchors.fill: parent
              hoverEnabled: true
              cursorShape: Qt.PointingHandCursor
              onClicked: root.runCtl(["deny"])
            }
          }
        }
      }
    }
  }

  // Click-through global Wayland Overlay hosting Brontes's own custom Ember ghost cursor
  // so Brontes can glide and click visually WITHOUT hijacking the user's real OS mouse.
  Variants {
    model: Quickshell.screens
    delegate: PanelWindow {
      id: cursorLayer
      required property var modelData
      screen: modelData

      visible: root.cursorVisible && root.cursorOpacity > 0.01
      anchors { top: true; bottom: true; left: true; right: true }
      color: "transparent"
      WlrLayershell.namespace: "pickforge-brontes-cursor"
      WlrLayershell.layer: WlrLayer.Overlay
      WlrLayershell.keyboardFocus: WlrKeyboardFocus.None
      exclusionMode: ExclusionMode.Ignore
      mask: Region {}

      Connections {
        target: root
        function onPaintSeqChanged() {
          if (cursorLayer.visible) ghostCursorCanvas.requestPaint()
        }
      }

      Item {
        x: Math.round(root.curX - 36)
        y: Math.round(root.curY - 36)
        width: 180
        height: 92
        opacity: root.cursorOpacity

        // Official Pickforge Pulse: 3 concentric Ember/Marble rings expanding 4 -> 20 px over 460 ms.
        Canvas {
          id: ghostCursorCanvas
          width: 72
          height: 72
          onPaint: {
            var ctx = getContext("2d")
            ctx.reset()
            var ox = 36
            var oy = 36

            if (root.glideProgress >= 0.96 && root.rippleProgress < 1.0) {
              var t = root.rippleProgress
              var eased = 1.0 - Math.pow(1.0 - t, 3)
              var radius = 4.0 + 16.0 * eased
              var stroke = 2.0
              var alpha = Math.max(0.0, 1.0 - t)

              ctx.beginPath()
              ctx.arc(ox, oy, radius, 0, Math.PI * 2)
              ctx.strokeStyle = "rgba(255,122,26," + alpha + ")"
              ctx.lineWidth = stroke
              ctx.stroke()

              var innerR = Math.max(1.0, radius - stroke)
              ctx.beginPath()
              ctx.arc(ox, oy, innerR, 0, Math.PI * 2)
              ctx.strokeStyle = "rgba(233,230,223," + (alpha * 0.5) + ")"
              ctx.lineWidth = stroke * 0.5
              ctx.stroke()

              ctx.beginPath()
              ctx.arc(ox, oy, innerR, 0, Math.PI * 2)
              ctx.strokeStyle = "rgba(255,122,26," + (alpha * 0.125) + ")"
              ctx.lineWidth = stroke * 2.0
              ctx.stroke()
            }
          }
        }

        // Official Pickforge Obsidian Kite cursor (hotspot at 12,12 inside 48x48 sprite).
        Image {
          x: 24
          y: 24
          width: 48
          height: 48
          source: Qt.resolvedUrl("assets/brontes-cursor.png")
          smooth: true
          mipmap: true
        }

        // Official floating "Brontes" pill tucked at lower-right (+15, +18), HOLD 320ms then FADE 280ms.
        Rectangle {
          x: 51
          y: 54
          implicitWidth: Math.max(77, cursorTagRow.implicitWidth + 18)
          implicitHeight: 24
          radius: 12
          color: "#17171A"
          border.width: 1
          border.color: Qt.rgba(1, 1, 1, 0.14)
          opacity: {
            if (root.glideProgress < 1.0) return 1.0
            if (root.cursorIdleSec <= 0.32) return 1.0
            return Math.max(0.0, 1.0 - (root.cursorIdleSec - 0.32) / 0.28)
          }
          visible: opacity > 0.01

          RowLayout {
            id: cursorTagRow
            anchors.verticalCenter: parent.verticalCenter
            anchors.left: parent.left
            anchors.leftMargin: 9
            spacing: 6

            Rectangle {
              width: 6
              height: 6
              radius: 3
              color: root.brandEmber
            }

            Text {
              textFormat: Text.PlainText
              text: "Brontes"
              color: "#F2F2F3"
              font.family: "Geist"
              font.pixelSize: 12
              font.weight: Font.Medium
            }
          }
        }
      }
    }
  }
}
