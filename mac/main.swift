// Seam as a Mac app: one window with Seam inside, served from the app itself, so it needs no browser and
// no internet. The AI stem models are fetched the first time they are needed and kept in
// ~/Library/Application Support/Seam. Songs and mixes stay in the app's own storage on this Mac.
import Cocoa
import WebKit

let BACK = NSColor(srgbRed: 15 / 255, green: 26 / 255, blue: 22 / 255, alpha: 1)
// The two stem models. These are the only files that may be fetched from the internet (aistems.js asks for them).
let VOICE = "huggingface.co/musetric/mel-band-roformer-duality-student-onnx/resolve/741b477ba585290d0a5ca6310ad44230be544c62/duality_student_core_t1100.onnx"
let BAND = "huggingface.co/timcsy/demucs-web-onnx/resolve/main/htdemucs_embedded.onnx"
let MAY_KEEP = [VOICE, VOICE + ".data", BAND]
let TYPES = ["html": "text/html; charset=utf-8", "js": "text/javascript", "mjs": "text/javascript", "css": "text/css", "json": "application/json",
             "wasm": "application/wasm", "wav": "audio/wav", "svg": "image/svg+xml", "png": "image/png"]

// ---------- seam://app/… : Seam's own files, /_kept/<address> for the models, /_split for a song's stems ----------
final class Files: NSObject, WKURLSchemeHandler, URLSessionDataDelegate {
  let root: URL, kept: URL
  private var live = Set<ObjectIdentifier>()                       // requests the page still wants (main thread)
  private let disk = DispatchQueue(label: "seam.files", attributes: .concurrent)
  private struct Fetch { let task: WKURLSchemeTask, to: URL, part: URL, out: FileHandle; var got: Int64 = 0, all: Int64 = -1 }
  private var fetches: [Int: Fetch] = [:]                          // main thread
  private lazy var net = URLSession(configuration: .ephemeral, delegate: self, delegateQueue: .main)

  init(root: URL, kept: URL) { self.root = root.standardizedFileURL; self.kept = kept.standardizedFileURL }

  func webView(_ w: WKWebView, start t: WKURLSchemeTask) {
    live.insert(ObjectIdentifier(t))
    let url = t.request.url!, path = url.path
    if path.hasPrefix("/_kept/") {
      let from = String(path.dropFirst(7)), file = kept.appendingPathComponent(from).standardizedFileURL
      guard MAY_KEEP.contains(from), file.path.hasPrefix(kept.path + "/") else { return fail(t, 403) }
      if FileManager.default.fileExists(atPath: file.path) { return send(file, t, ["X-Kept": "1"]) }
      if t.request.httpMethod == "HEAD" { return fail(t, 404) }
      return fetch(from, file, t)
    }
    if path == "/_split" { return split(t) }
    let file = root.appendingPathComponent(path == "/" ? "index.html" : path).standardizedFileURL
    guard file.path.hasPrefix(root.path + "/"), FileManager.default.fileExists(atPath: file.path) else { return fail(t, 404) }
    send(file, t)
  }

  func webView(_ w: WKWebView, stop t: WKURLSchemeTask) {
    live.remove(ObjectIdentifier(t))
    for (id, f) in fetches where f.task === t { drop(id); net.getAllTasks { $0.first { $0.taskIdentifier == id }?.cancel() } }
  }

  private func head(_ t: WKURLSchemeTask, _ status: Int, _ file: URL?, _ size: Int64, _ more: [String: String] = [:]) {
    var h = ["Content-Type": TYPES[file?.pathExtension ?? ""] ?? "application/octet-stream", "Cache-Control": "no-cache"]
    if size >= 0 { h["Content-Length"] = String(size) }
    h.merge(more) { $1 }
    t.didReceive(HTTPURLResponse(url: t.request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: h)!)
  }
  private func end(_ t: WKURLSchemeTask) { live.remove(ObjectIdentifier(t)); t.didFinish() }
  private func fail(_ t: WKURLSchemeTask, _ status: Int) { head(t, status, nil, 0); end(t) }

  // The body is a song at 44.1 kHz, left then right, as 32-bit floats. The answer comes as numbers of the same
  // kind: how far it is (0 to 1) after each piece, then 2 and drums, bass and voice (left, right each), or -1 and
  // what went wrong. One model at a time is loaded, and none once the last song is done.
  private let gpu = DispatchQueue(label: "seam.split", qos: .userInitiated)
  private var model: (at: String, it: Model)?, rest: DispatchWorkItem?      // on the gpu queue
  private func load(_ at: String) throws -> Model {
    if let m = model, m.at == at { return m.it }
    model = nil
    let f = kept.appendingPathComponent(at), more = f.appendingPathExtension("data")
    let m = try Model(f, data: FileManager.default.fileExists(atPath: more.path) ? more : nil)
    model = (at, m)
    return m
  }
  private func split(_ t: WKURLSchemeTask) {
    let body = t.request.httpBody ?? t.request.httpBodyStream.map(read) ?? Data(), n = body.count / 8, id = ObjectIdentifier(t)
    guard n > 0, body.count % 8 == 0 else { return fail(t, 400) }
    head(t, 200, nil, -1)
    func say(_ x: Float, _ more: [Data] = []) -> Bool {
      DispatchQueue.main.sync {
        guard live.contains(id) else { return false }
        t.didReceive(withUnsafeBytes(of: x) { Data($0) }); more.forEach(t.didReceive)
        return true
      }
    }
    gpu.async {
      self.rest?.cancel()
      autoreleasepool {
        func side(_ k: Int) -> Side { Side(unsafeUninitializedCapacity: n) { p, c in body.withUnsafeBytes { p.baseAddress!.initialize(from: ($0.baseAddress! + k * n * 4).assumingMemoryBound(to: Float.self), count: n) }; c = n } }
        do {
          let s = Splitter(voice: { try self.load(VOICE) }, band: { try self.load(BAND) })
          _ = say(2, try s.split(side(0), side(1)) { say($0) }.map { $0.withUnsafeBytes { Data($0) } })
        } catch is Stopped {} catch { _ = say(-1, [Data("\(error)".utf8)]) }
      }
      let rest = DispatchWorkItem { self.model = nil }
      self.rest = rest; self.gpu.asyncAfter(deadline: .now() + 5, execute: rest)
      DispatchQueue.main.async { if self.live.contains(id) { self.end(t) } }
    }
  }
  private func read(_ s: InputStream) -> Data {
    var d = Data(), b = [UInt8](repeating: 0, count: 1 << 20)
    s.open(); defer { s.close() }
    while case let n = s.read(&b, maxLength: b.count), n > 0 { d.append(b, count: n) }
    return d
  }

  private func send(_ file: URL, _ t: WKURLSchemeTask, _ more: [String: String] = [:]) {
    let size = (try? FileManager.default.attributesOfItem(atPath: file.path)[.size] as? Int64) ?? 0
    head(t, 200, file, size, more)
    if t.request.httpMethod == "HEAD" { return end(t) }
    let id = ObjectIdentifier(t)
    disk.async {
      let h = try? FileHandle(forReadingFrom: file)
      var on = true
      while on, let d = try? h?.read(upToCount: 4 << 20), !d.isEmpty {
        DispatchQueue.main.sync { on = self.live.contains(id); if on { t.didReceive(d) } }
      }
      try? h?.close()
      DispatchQueue.main.async { if self.live.contains(id) { self.end(t) } }
    }
  }

  // From the internet to the page and to the disk at once. It is only kept when all of it arrived.
  private func fetch(_ from: String, _ file: URL, _ t: WKURLSchemeTask) {
    let part = file.deletingLastPathComponent().appendingPathComponent(".\(UUID().uuidString).part")
    do {
      try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
      FileManager.default.createFile(atPath: part.path, contents: nil)
      let task = net.dataTask(with: URL(string: "https://" + from)!)
      fetches[task.taskIdentifier] = Fetch(task: t, to: file, part: part, out: try FileHandle(forWritingTo: part))
      task.resume()
    } catch { fail(t, 500) }
  }
  @discardableResult private func drop(_ id: Int) -> Fetch? {
    guard let f = fetches.removeValue(forKey: id) else { return nil }
    try? f.out.close(); try? FileManager.default.removeItem(at: f.part)
    return f
  }
  func urlSession(_ s: URLSession, dataTask: URLSessionDataTask, didReceive r: URLResponse, completionHandler go: @escaping (URLSession.ResponseDisposition) -> Void) {
    let id = dataTask.taskIdentifier, status = (r as? HTTPURLResponse)?.statusCode ?? 0
    guard let f = fetches[id] else { return go(.cancel) }
    if status != 200 { drop(id); fail(f.task, status == 0 ? 502 : status); return go(.cancel) }
    fetches[id]!.all = r.expectedContentLength
    head(f.task, 200, f.to, r.expectedContentLength)
    go(.allow)
  }
  func urlSession(_ s: URLSession, dataTask: URLSessionDataTask, didReceive d: Data) {
    let id = dataTask.taskIdentifier
    guard let f = fetches[id] else { return }
    do { try f.out.write(contentsOf: d) } catch { drop(id); live.remove(ObjectIdentifier(f.task)); f.task.didFailWithError(error); return dataTask.cancel() }
    fetches[id]!.got += Int64(d.count)
    f.task.didReceive(d)
  }
  func urlSession(_ s: URLSession, task: URLSessionTask, didCompleteWithError e: Error?) {
    guard let f = fetches[task.taskIdentifier] else { return }
    if e == nil, f.all < 0 || f.got == f.all {
      try? f.out.close(); try? FileManager.default.moveItem(at: f.part, to: f.to)
      fetches[task.taskIdentifier] = nil
      end(f.task)
    } else {
      drop(task.taskIdentifier); live.remove(ObjectIdentifier(f.task))
      f.task.didFailWithError(e ?? URLError(.networkConnectionLost))
    }
  }
}

// ---------- the window ----------
final class App: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
  var window: NSWindow!, web: WKWebView!, files: Files!
  // Seam --check <folder> <page> <script>: open a page of a working copy in the app, with storage of its own,
  // print what the script gives and quit. For the tests.
  let check: [String]? = { let a = CommandLine.arguments; return a.count == 5 && a[1] == "--check" ? Array(a[2...]) : nil }()

  func applicationDidFinishLaunching(_ n: Notification) {
    let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("Seam")
    files = Files(root: check.map { URL(fileURLWithPath: $0[0]) } ?? Bundle.main.resourceURL!.appendingPathComponent("web"), kept: support.appendingPathComponent("models"))

    let c = WKWebViewConfiguration()
    c.setURLSchemeHandler(files, forURLScheme: "seam")
    c.mediaTypesRequiringUserActionForPlayback = []
    c.preferences.inactiveSchedulingPolicy = .none                 // keep mixing when the window is covered or hidden
    let slow = NSSelectorFromString("_setHiddenPageDOMTimerThrottlingEnabled:")
    if c.preferences.responds(to: slow) { c.preferences.perform(slow, with: nil) }
    c.websiteDataStore = check == nil ? .default() : WKWebsiteDataStore(forIdentifier: UUID(uuidString: "5EA35EA3-0000-4000-8000-000000000001")!)
    // Songs live in the page's storage: it must never be tidied away because the app wasn't opened for a week.
    let keep = NSSelectorFromString("_setResourceLoadStatisticsEnabled:")
    if c.websiteDataStore.responds(to: keep) { c.websiteDataStore.perform(keep, with: nil) }
    c.userContentController.addUserScript(WKUserScript(source: "navigator.storage?.persist?.().catch(() => {})", injectionTime: .atDocumentStart, forMainFrameOnly: true))
    if check != nil {
      c.userContentController.add(self, name: "log"); c.userContentController.add(self, name: "done")
      c.userContentController.addUserScript(WKUserScript(source: "for (const k of ['warn', 'error']) { const f = console[k]; console[k] = (...a) => { f(...a); webkit.messageHandlers.log.postMessage(k + ': ' + a.map(x => x?.stack || String(x)).join(' ')); }; } addEventListener('error', e => console.error(e.message));", injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }

    web = WKWebView(frame: .zero, configuration: c)
    web.navigationDelegate = self; web.uiDelegate = self
    web.underPageBackgroundColor = BACK
    web.setValue(false, forKey: "drawsBackground")                 // no white flash while it opens
    web.allowsMagnification = false
    let seen = NSSelectorFromString("_setWindowOcclusionDetectionEnabled:")
    if web.responds(to: seen) { web.perform(seen, with: nil) }

    window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1440, height: 900), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    window.title = "Seam"; window.titlebarAppearsTransparent = true; window.titleVisibility = .hidden
    window.appearance = NSAppearance(named: .darkAqua); window.backgroundColor = BACK
    window.minSize = NSSize(width: 480, height: 480); window.isReleasedWhenClosed = false
    window.contentView = web; window.delegate = self; window.center()
    if check == nil { window.setFrameAutosaveName("Seam"); makeMenu() }
    window.makeKeyAndOrderFront(nil); window.makeFirstResponder(web)
    web.load(URLRequest(url: URL(string: "seam://app/" + (check?[1] ?? "index.html"))!))
    if check == nil { NSApp.activate(ignoringOtherApps: true) }
  }

  func webView(_ w: WKWebView, didFinish n: WKNavigation!) {
    guard let js = check?[2] else { return }
    // Not callAsyncJavaScript: it forgets a script that takes minutes.
    w.evaluateJavaScript("(async () => {\(js)\n})().then(r => webkit.messageHandlers.done.postMessage(String(r)), e => webkit.messageHandlers.done.postMessage('failed: ' + (e.stack || e))); 0")
  }
  func userContentController(_ u: WKUserContentController, didReceive m: WKScriptMessage) {
    if m.name == "done" { print(m.body); exit(0) }
    FileHandle.standardError.write(Data("\(m.body)\n".utf8))
  }

  // Links to other places open in the browser; only Seam opens here.
  func webView(_ w: WKWebView, decidePolicyFor a: WKNavigationAction, decisionHandler go: @escaping (WKNavigationActionPolicy) -> Void) {
    guard let u = a.request.url, a.targetFrame?.isMainFrame != false, u.scheme != "seam", u.scheme != "about", u.scheme != "blob" else { return go(.allow) }
    if u.scheme == "https" || u.scheme == "http" { NSWorkspace.shared.open(u) }
    go(.cancel)
  }
  func webView(_ w: WKWebView, createWebViewWith c: WKWebViewConfiguration, for a: WKNavigationAction, windowFeatures f: WKWindowFeatures) -> WKWebView? {
    if let u = a.request.url, u.scheme == "https" || u.scheme == "http" { NSWorkspace.shared.open(u) }
    return nil
  }
  func webView(_ w: WKWebView, runOpenPanelWith p: WKOpenPanelParameters, initiatedByFrame f: WKFrameInfo, completionHandler done: @escaping ([URL]?) -> Void) {
    let o = NSOpenPanel()
    o.allowsMultipleSelection = p.allowsMultipleSelection; o.canChooseDirectories = p.allowsDirectories; o.canChooseFiles = !p.allowsDirectories
    o.beginSheetModal(for: window) { done($0 == .OK ? o.urls : nil) }
  }
  func webViewWebContentProcessDidTerminate(_ w: WKWebView) {
    if check != nil { print("the page crashed"); exit(2) }
    w.reload()
  }

  // ---------- closing ----------
  func applicationShouldTerminateAfterLastWindowClosed(_ a: NSApplication) -> Bool { true }
  func windowShouldClose(_ w: NSWindow) -> Bool { NSApp.terminate(nil); return false }
  func applicationShouldTerminate(_ a: NSApplication) -> NSApplication.TerminateReply {
    var answered = false
    let reply: (Bool) -> Void = { if !answered { answered = true; a.reply(toApplicationShouldTerminate: $0) } }
    ifSaved("Quit without saving?", "Quit") { reply($0) }
    DispatchQueue.main.asyncAfter(deadline: .now() + 3) { if self.window.attachedSheet == nil { reply(true) } }   // the page doesn't answer
    return .terminateLater
  }
  private func ifSaved(_ title: String, _ go: String, _ then: @escaping (Bool) -> Void) {
    web.evaluateJavaScript("!!window.__seam?.S.draft?.dirty") { v, _ in
      guard v as? Bool == true else { return then(true) }
      let a = NSAlert(); a.messageText = title; a.informativeText = "Your last changes to this transition aren't saved."
      a.addButton(withTitle: "Cancel"); a.addButton(withTitle: go)
      a.beginSheetModal(for: self.window) { then($0 == .alertSecondButtonReturn) }
    }
  }

  // ---------- menus ----------
  @objc func addSongs() { web.evaluateJavaScript("document.getElementById('fileInput').click()") }
  @objc func reload() { ifSaved("Reload without saving?", "Reload") { if $0 { self.web.load(URLRequest(url: URL(string: "seam://app/index.html")!)) } } }
  private func makeMenu() {
    let bar = NSMenu()
    func menu(_ title: String, _ items: [NSMenuItem]) { let m = NSMenu(title: title), i = NSMenuItem(); items.forEach(m.addItem); i.submenu = m; bar.addItem(i) }
    func item(_ t: String, _ a: Selector?, _ k: String = "", _ mods: NSEvent.ModifierFlags = .command, _ to: AnyObject? = nil) -> NSMenuItem {
      let i = NSMenuItem(title: t, action: a, keyEquivalent: k); i.keyEquivalentModifierMask = mods; i.target = to; return i
    }
    menu("Seam", [item("About Seam", #selector(NSApplication.orderFrontStandardAboutPanel(_:))), .separator(),
                  item("Hide Seam", #selector(NSApplication.hide(_:)), "h"), item("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]),
                  .separator(), item("Quit Seam", #selector(NSApplication.terminate(_:)), "q")])
    menu("File", [item("Add Songs…", #selector(addSongs), "o", .command, self), .separator(), item("Reload Seam", #selector(reload), "r", .command, self)])
    menu("Edit", [item("Undo", Selector(("undo:")), "z"), item("Redo", Selector(("redo:")), "z", [.command, .shift]), .separator(),
                  item("Cut", #selector(NSText.cut(_:)), "x"), item("Copy", #selector(NSText.copy(_:)), "c"), item("Paste", #selector(NSText.paste(_:)), "v"), item("Select All", #selector(NSText.selectAll(_:)), "a")])
    menu("Window", [item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"), item("Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control]), item("Close", #selector(NSWindow.performClose(_:)), "w")])
    NSApp.mainMenu = bar
  }
}

let app = NSApplication.shared, seam = App()
app.delegate = seam
app.setActivationPolicy(seam.check == nil ? .regular : .accessory)
// Playing a mix must not be slowed down to save power while another app is in front.
let awake = ProcessInfo.processInfo.beginActivity(options: [.userInitiatedAllowingIdleSystemSleep], reason: "Playing a mix")
app.run()
