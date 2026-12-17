// Vibe Deck dial hotkeys — lets the D200X dials drive the deck.
//
// Ulanzi Studio never delivers dial events to plugins, but a dial CAN send a
// stock hotkey (one per gesture). The dials send otherwise-unused Hyper
// (⌃⌥⇧⌘) combos; this tiny agent registers them as global hotkeys and turns
// them into bridge calls:
//   left dial   rotate → /tool/prev | /tool/next   (switch Claude/Codex/Cursor/Gemini)
//               press  → /dial/tool_press          (the tool's picker)
//   middle dial rotate → /dial/session_prev | /dial/session_next
//               press  → /dial/session_press
// The plugin long-polls the bridge and runs the right keystroke for the
// active tool. Carbon RegisterEventHotKey needs no Accessibility permission,
// and the registered combo is consumed here, so no app ever sees it.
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

func hit(_ path: String) {
    guard let url = URL(string: "\(bridge)\(path)") else { return }
    var req = URLRequest(url: url); req.timeoutInterval = 2
    req.httpMethod = "POST"
    req.setValue("1", forHTTPHeaderField: "X-Vibe-Deck")
    URLSession.shared.dataTask(with: req) { data, _, err in
        if let err = err { log("\(path): bridge error \(err.localizedDescription)"); return }
        let body = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
        log("\(path): \(body.prefix(120))")
    }.resume()
}

let hyper = UInt32(controlKey | optionKey | shiftKey | cmdKey)
// (hotkey id, key code, bridge path). Letters are what the deck sends; the
// bracket pair is kept as a manual keyboard fallback for tool switching.
let bindings: [(UInt32, UInt32, String)] = [
    (1, UInt32(kVK_ANSI_J), "/tool/prev"),
    (2, UInt32(kVK_ANSI_L), "/tool/next"),
    (3, UInt32(kVK_ANSI_LeftBracket), "/tool/prev"),
    (4, UInt32(kVK_ANSI_RightBracket), "/tool/next"),
    (5, UInt32(kVK_ANSI_K), "/dial/tool_press"),
    (6, UInt32(kVK_ANSI_U), "/dial/session_prev"),
    (7, UInt32(kVK_ANSI_O), "/dial/session_next"),
    (8, UInt32(kVK_ANSI_I), "/dial/session_press"),
]

var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
InstallEventHandler(GetApplicationEventTarget(), { _, event, _ in
    var hk = EventHotKeyID()
    GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID),
                      nil, MemoryLayout<EventHotKeyID>.size, nil, &hk)
    if let b = bindings.first(where: { $0.0 == hk.id }) { log("hotkey \(b.2) (id \(hk.id))"); hit(b.2) }
    return noErr
}, 1, &spec, nil, nil)

for (id, code, path) in bindings {
    var ref: EventHotKeyRef?
    let st = RegisterEventHotKey(code, hyper, EventHotKeyID(signature: OSType(0x56444B48), id: id),
                                 GetApplicationEventTarget(), 0, &ref)
    log("register \(path) (id \(id)): \(st == noErr ? "ok" : "failed \(st)")")
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)  // no Dock icon, no menu bar, no focus steal
app.run()
