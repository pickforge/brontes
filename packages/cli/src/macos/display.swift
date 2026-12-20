import Foundation
import ScreenCaptureKit
import CoreImage
import ApplicationServices

// The SSH channel carries only JPEG frames out and bounded input events in.
final class Display: NSObject, SCStreamOutput, SCStreamDelegate {
    let context = CIContext()
    let color = CGColorSpaceCreateDeviceRGB()
    var stream: SCStream?
    func stream(_ stream: SCStream, didStopWithError error: Error) { exit(1) }
    func stream(_ stream: SCStream, didOutputSampleBuffer buffer: CMSampleBuffer,
                of type: SCStreamOutputType) {
        guard let info = CMSampleBufferGetSampleAttachmentsArray(buffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let status = info.first?[.status] as? Int, status == SCFrameStatus.complete.rawValue,
              let pixels = buffer.imageBuffer,
              let frame = context.jpegRepresentation(of: CIImage(cvPixelBuffer: pixels),
                 colorSpace: color, options: [kCGImageDestinationLossyCompressionQuality as CIImageRepresentationOption: 0.70])
            else { return }
        var length = UInt32(frame.count).bigEndian
        do {
            try FileHandle.standardOutput.write(contentsOf: Data(bytes: &length, count: 4))
            try FileHandle.standardOutput.write(contentsOf: frame)
        } catch { exit(1) }
    }
    func start() async throws {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        guard let screen = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) else { exit(2) }
        let config = SCStreamConfiguration()
        config.width = min(1920, screen.width)
        config.height = screen.height * config.width / screen.width
        config.minimumFrameInterval = CMTime(value: 1, timescale: 15)
        config.showsCursor = true
        config.queueDepth = 3
        let filter = SCContentFilter(display: screen, excludingWindows: [])
        let capture = SCStream(filter: filter, configuration: config, delegate: self)
        try capture.addStreamOutput(self, type: .screen, sampleHandlerQueue: DispatchQueue(label: "frames", autoreleaseFrequency: .workItem))
        stream = capture
        try await capture.startCapture()
    }
}

func input(_ line: String) {
    let parts = line.split(separator: " ")
    guard parts.count == 5, let a = Int(parts[1]), let b = Int(parts[2]),
          let c = Int(parts[3]), let flags = UInt64(parts[4]) else { return }
    let event: CGEvent?
    switch parts[0] {
    case "key" where (0...127).contains(a):
        event = CGEvent(keyboardEventSource: nil, virtualKey: CGKeyCode(a), keyDown: b != 0)
    case "text":
        guard let scalar = UnicodeScalar(a) else { return }
        let text = Array(String(scalar).utf16)
        for down in [true, false] {
            let key = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down)
            key?.keyboardSetUnicodeString(stringLength: text.count, unicodeString: text)
            key?.post(tap: .cghidEventTap)
        }
        return
    case "wheel":
        event = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2,
                        wheel1: Int32(clamping: a), wheel2: Int32(clamping: b), wheel3: 0)
    default:
        guard let kind = UInt32(parts[0]), [1,2,3,4,5,6,7].contains(kind),
              let type = CGEventType(rawValue: kind) else { return }
        let rect = CGDisplayBounds(CGMainDisplayID())
        let point = CGPoint(x: rect.minX + CGFloat(a) * rect.width / 65536,
                            y: rect.minY + CGFloat(b) * rect.height / 65536)
        guard rect.contains(point) else { return }
        event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point,
                        mouseButton: [3,4,7].contains(kind) ? .right : .left)
        if c > 0 { event?.setIntegerValueField(.mouseEventClickState, value: Int64(c)) }
    }
    event?.flags = CGEventFlags(rawValue: flags)
    event?.post(tap: .cghidEventTap)
}

guard CGPreflightScreenCaptureAccess(), AXIsProcessTrusted() else { exit(3) }
let display = Display()
DispatchQueue.global().async {
    while let line = readLine() { input(line) }
    exit(0)
}
Task {
    do {
        try FileHandle.standardOutput.write(contentsOf: Data("\n__BRONTES_MAC_STREAM_V1__\n".utf8))
        try await display.start()
    } catch { exit(4) }
}
dispatchMain()
