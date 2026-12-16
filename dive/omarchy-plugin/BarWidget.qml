pragma ComponentBehavior: Bound

import QtQuick
import QtQuick.Layouts
import Quickshell
import Quickshell.Io
import qs.Commons
import qs.Commons as Commons
import qs.Ui

BarWidget {
  id: root
  moduleName: "pickforge.brontes-dive"
  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  property bool popupOpen: false
  property bool running: false
  property bool handsRunning: true
  property bool alwaysAwake: true
  property bool busy: false
  property string divePhase: "off"
  property bool laliaPaused: false
  property string transcriptText: ""
  property string lastActionText: ""
  property int sttMs: 0
  property string pendingText: ""

  readonly property string glyphMicOn: "󰍬"
  readonly property string glyphMicOff: "󰍭"
  readonly property string glyphMicWake: "󰍮"
  readonly property string glyphMicConfirm: "󱦉"
  readonly property string glyphStop: "󰓛"

  readonly property color popupText: Commons.Color.popups.text
  readonly property color popupMuted: Qt.rgba(popupText.r, popupText.g, popupText.b, 0.65)
  readonly property color accentColor: Commons.Color.accent
  readonly property color urgentColor: bar ? bar.urgent : Commons.Color.urgent

  Commons.Translations {
    id: strings
    directory: Qt.resolvedUrl("i18n")
  }

  function close() {
    popupOpen = false
  }

  function sanitizeText(raw, limit) {
    var clean = String(raw || "").replace(/[<>]/g, "").replace(/\s+/g, " ").trim()
    return clean.length > limit ? clean.slice(0, limit) : clean
  }

  function phaseLabel() {
    if (!running || divePhase === "off") return strings.t("phase.off")
    if (divePhase === "paused_lalia" || laliaPaused) return strings.t("phase.laliaPaused")
    if (divePhase === "starting") return strings.t("phase.starting")
    if (divePhase === "confirming") return strings.t("phase.confirming")
    if (divePhase === "hearing") return strings.t("phase.hearing")
    if (divePhase === "acting") return strings.t("phase.acting")
    if (divePhase === "awake") return strings.t("phase.awake")
    return strings.t("phase.asleep")
  }

  function currentGlyph() {
    if (!running || divePhase === "off") return glyphMicOff
    if (divePhase === "confirming") return glyphMicConfirm
    if (divePhase === "paused_lalia" || laliaPaused) return glyphMicWake
    if (divePhase === "awake" || divePhase === "hearing" || divePhase === "acting") return glyphMicOn
    return glyphMicWake
  }

  function applyStatus(rawLine) {
    var txt = String(rawLine || "").trim()
    if (txt === "") return
    var parsed
    try { parsed = JSON.parse(txt) } catch (e) { return }
    if (!parsed || typeof parsed !== "object") return
    running = !!parsed.running
    handsRunning = !!parsed.handsRunning
    alwaysAwake = parsed.alwaysAwake !== undefined ? !!parsed.alwaysAwake : true
    divePhase = sanitizeText(parsed.phase || (running ? "awake" : "off"), 24)
    laliaPaused = !!parsed.laliaPaused
    transcriptText = sanitizeText(parsed.transcript || "", 90)
    lastActionText = sanitizeText(parsed.lastAction || "", 64)
    sttMs = Math.max(0, Math.min(60000, Number(parsed.sttMs) || 0))
    pendingText = sanitizeText(parsed.pendingText || "", 64)
  }

  function runCtl(args) {
    if (actionProc.running) return
    busy = true
    actionProc.command = ["env", "--", "brontes-dive-ctl"].concat(args)
    actionProc.running = true
  }

  function toggleMic() {
    runCtl(running ? ["stop"] : ["start"])
  }

  function toggleMode() {
    runCtl(["set-mode", alwaysAwake ? "wake" : "continuous"])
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
      onStreamFinished: {
        root.busy = false
        root.applyStatus(this.text)
      }
    }
    onExited: root.busy = false
  }

  WidgetButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    text: root.currentGlyph()
    active: root.running && !root.laliaPaused && (root.divePhase === "hearing" || root.divePhase === "confirming" || root.divePhase === "awake")
    tooltipText: root.running
      ? strings.t("tooltip.on").arg(root.sanitizeText(root.phaseLabel(), 32))
      : strings.t("tooltip.off")
    onPressed: function(mouseButton) {
      if (mouseButton === Qt.RightButton || mouseButton === Qt.MiddleButton) {
        root.toggleMic()
      } else {
        root.popupOpen = !root.popupOpen
      }
    }
  }

  PopupCard {
    id: popup
    anchorItem: root
    bar: root.bar
    owner: root
    open: root.popupOpen
    contentWidth: popup.fittedContentWidth(Style.space(310))
    contentHeight: popup.fittedContentHeight(column.implicitHeight)

    ColumnLayout {
      id: column
      width: parent.width
      spacing: Style.space(10)

      RowLayout {
        Layout.fillWidth: true
        spacing: Style.space(8)

        Rectangle {
          width: Style.space(8)
          height: Style.space(8)
          radius: width / 2
          color: !root.running
            ? root.popupMuted
            : (root.divePhase === "confirming" ? root.urgentColor : root.accentColor)
          Behavior on color { ColorAnimation { duration: Style.duration(160) } }
        }

        ColumnLayout {
          Layout.fillWidth: true
          spacing: Style.space(1)

          Text {
            textFormat: Text.PlainText
            text: strings.t("title")
            color: root.popupText
            font.family: Style.font.family
            font.pixelSize: Style.font.subtitle
            font.bold: true
            elide: Text.ElideRight
            Layout.fillWidth: true
          }

          Text {
            textFormat: Text.PlainText
            text: root.phaseLabel()
            color: root.divePhase === "confirming" ? root.urgentColor : root.popupMuted
            font.family: Style.font.family
            font.pixelSize: Style.font.bodySmall
            elide: Text.ElideRight
            Layout.fillWidth: true
          }
        }

        ToggleSwitch {
          checked: root.running
          busy: root.busy
          foreground: root.popupText
          accent: root.accentColor
          onToggled: root.toggleMic()
        }
      }

      PanelSeparator {
        Layout.fillWidth: true
      }

      RowLayout {
        Layout.fillWidth: true
        spacing: Style.space(8)

        ColumnLayout {
          Layout.fillWidth: true
          spacing: Style.space(1)

          Text {
            textFormat: Text.PlainText
            text: strings.t("mode.label")
            color: root.popupText
            font.family: Style.font.family
            font.pixelSize: Style.font.body
            Layout.fillWidth: true
          }

          Text {
            textFormat: Text.PlainText
            text: root.alwaysAwake ? strings.t("mode.continuous") : strings.t("mode.wake")
            color: root.popupMuted
            font.family: Style.font.family
            font.pixelSize: Style.font.bodySmall
            Layout.fillWidth: true
          }
        }

        ToggleSwitch {
          checked: root.alwaysAwake
          busy: root.busy
          foreground: root.popupText
          accent: root.accentColor
          onToggled: root.toggleMode()
        }
      }

      Rectangle {
        Layout.fillWidth: true
        implicitHeight: activityCol.implicitHeight + Style.space(14)
        radius: Style.cornerRadius
        color: Qt.rgba(root.popupText.r, root.popupText.g, root.popupText.b, 0.06)

        ColumnLayout {
          id: activityCol
          anchors.fill: parent
          anchors.margins: Style.space(7)
          spacing: Style.space(3)

          Text {
            textFormat: Text.PlainText
            text: root.transcriptText !== "" ? root.transcriptText : strings.t("transcript.empty")
            color: root.transcriptText !== "" ? root.popupText : root.popupMuted
            font.family: Style.font.family
            font.pixelSize: Style.font.body
            wrapMode: Text.Wrap
            maximumLineCount: 2
            elide: Text.ElideRight
            Layout.fillWidth: true
          }

          Text {
            visible: root.lastActionText !== "" || root.sttMs > 0
            textFormat: Text.PlainText
            text: (root.lastActionText !== "" ? root.lastActionText : "")
              + (root.sttMs > 0
                ? (root.lastActionText !== "" ? " · " : "") + Commons.I18n.formatNumber(root.sttMs) + " ms"
                : "")
            color: root.popupMuted
            font.family: Style.font.family
            font.pixelSize: Style.font.bodySmall
            elide: Text.ElideRight
            Layout.fillWidth: true
          }
        }
      }

      ColumnLayout {
        visible: root.divePhase === "confirming" && root.pendingText !== ""
        Layout.fillWidth: true
        spacing: Style.space(6)

        Text {
          textFormat: Text.PlainText
          text: strings.t("confirm.prompt").arg(root.pendingText)
          color: root.urgentColor
          font.family: Style.font.family
          font.pixelSize: Style.font.body
          font.bold: true
          wrapMode: Text.Wrap
          Layout.fillWidth: true
        }

        RowLayout {
          Layout.fillWidth: true
          spacing: Style.space(6)

          Button {
            Layout.fillWidth: true
            text: strings.t("action.confirm")
            bordered: true
            selected: true
            foreground: root.popupText
            accent: root.accentColor
            onClicked: root.runCtl(["confirm"])
          }

          Button {
            Layout.fillWidth: true
            text: strings.t("action.deny")
            bordered: true
            foreground: root.popupText
            accent: root.urgentColor
            onClicked: root.runCtl(["deny"])
          }
        }
      }

      RowLayout {
        Layout.fillWidth: true
        spacing: Style.space(8)

        Text {
          textFormat: Text.PlainText
          text: root.handsRunning ? strings.t("hands.ready") : strings.t("hands.off")
          color: root.popupMuted
          font.family: Style.font.family
          font.pixelSize: Style.font.bodySmall
          Layout.fillWidth: true
        }

        Button {
          visible: root.running
          text: strings.t("action.stop")
          iconText: root.glyphStop
          bordered: true
          foreground: root.popupText
          accent: root.urgentColor
          onClicked: root.runCtl(["abort"])
        }
      }
    }
  }
}
