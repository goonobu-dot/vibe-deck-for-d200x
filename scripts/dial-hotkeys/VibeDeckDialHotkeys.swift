// Vibe Deck dial hotkeys — lets a D200X dial switch tool profiles.
//
// Ulanzi Studio never delivers dial events to plugins, but a dial CAN send a
// stock hotkey. This tiny agent registers two otherwise-unused global hotkeys
// (Hyper = ⌃⌥⇧⌘ plus [ / ]) and turns them into bridge profile switches.
// Carbon RegisterEventHotKey needs no Accessibility permission, and the
// registered combo is consumed here, so no app ever sees the keystroke.
import AppKit
import Carbon.HIToolbox

let bridge = ProcessInfo.processInfo.environment["VIBE_DECK_BRIDGE"] ?? "http://127.0.0.1:17823"

func log(_ s: String) {
    let line = "[\(ISO8601DateFormatter().string(from: Date()))] \(s)\n"
    let path = NSHomeDirectory() + "/Library/Logs/vibe-deck-dial-hotkeys.log"
    if let h = FileHandle(forWritingAtPath: path) {
        h.seekToEndOfFile(); h.write(line.data(using: .utf8)!); h.closeFile()
    } else {
        FileManager.default.createFile(atPath: path, contents: line.data(using: .utf8))
    }
}

func hit(_ direction: String) {
    guard let url = URL(string: "\(bridge)/profile/\(direction)") else { return }
    var req = URLRequest(url: url); req.timeoutInterval = 2
    req.httpMethod = "POST"
    req.setValue("1", forHTTPHeaderField: "X-Vibe-Deck")
    URLSession.shared.dataTask(with: req) { data, _, err in
        if let err = err { log("\(direction): bridge error \(err.localizedDescription)"); return }
        let body = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
        log("\(direction): \(body.prefix(120))")
    }.resume()
}

let hyper = UInt32(controlKey | optionKey | shiftKey | cmdKey)
// Letters are what the deck sends (every hotkey recorder handles them);
// the bracket pair is kept as a manual fallback.
let bindings: [(UInt32, UInt32, String)] = [
    (1, UInt32(kVK_ANSI_J), "prev"),
    (2, UInt32(kVK_ANSI_L), "next"),
    (3, UInt32(kVK_ANSI_LeftBracket), "prev"),
    (4, UInt32(kVK_ANSI_RightBracket), "next"),
]

var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
InstallEventHandler(GetApplicationEventTarget(), { _, event, _ in
    var hk = EventHotKeyID()
    GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID),
                      nil, MemoryLayout<EventHotKeyID>.size, nil, &hk)
    if let b = bindings.first(where: { $0.0 == hk.id }) { log("hotkey \(b.2) (id \(hk.id))"); hit(b.2) }
    return noErr
}, 1, &spec, nil, nil)

for (id, code, name) in bindings {
    var ref: EventHotKeyRef?
    let st = RegisterEventHotKey(code, hyper, EventHotKeyID(signature: OSType(0x56444B48), id: id),
                                 GetApplicationEventTarget(), 0, &ref)
    log("register \(name): \(st == noErr ? "ok" : "failed \(st)")")
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)  // no Dock icon, no menu bar, no focus steal
app.run()
