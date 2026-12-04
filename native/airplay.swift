// Apple's AirPlay device list and player, which Electron does not have.
// Reads one JSON command per line on stdin and writes one JSON event per line.
// The app's own player stays the master; this one follows it.
import AVKit
import AppKit

struct Command: Decodable {
  let cmd: String
  var path: String?
  var x, y, width, height: Double?
  var time, rate, volume: Double?
  var muted, seek: Bool?
}

func emit(_ event: String, _ value: Bool = true) {
  let data = try! JSONSerialization.data(withJSONObject: ["event": event, "value": value])
  FileHandle.standardOutput.write(data + Data("\n".utf8))
}

final class AirPlay: NSObject, NSApplicationDelegate, AVRoutePickerViewDelegate {
  let player = AVPlayer()
  let layer = AVPlayerLayer()
  let panel = KeyPanel(
    contentRect: NSRect(x: 0, y: 0, width: 28, height: 28),
    styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
  let picker = AVRoutePickerView(frame: NSRect(x: 0, y: 0, width: 28, height: 28))
  var observers: [NSKeyValueObservation] = []
  var itemObserver: NSKeyValueObservation?
  var last: Command?
  var target: Double?
  var seeking = false
  var corrected = Date.distantPast
  var path: String?

  func applicationDidFinishLaunching(_: Notification) {
    player.allowsExternalPlayback = true
    player.actionAtItemEnd = .pause
    player.isMuted = true
    layer.player = player
    let host = NSView(frame: picker.frame)
    host.wantsLayer = true
    layer.frame = host.bounds
    host.layer!.addSublayer(layer)
    picker.autoresizingMask = [.width, .height]
    picker.player = player
    picker.delegate = self
    host.addSubview(picker)
    panel.contentView = host
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = false
    // Sits over the app's own AirPlay button, which is the one people see.
    panel.alphaValue = 0.01
    panel.ignoresMouseEvents = true
    panel.level = .floating
    observers.append(
      player.observe(\.isExternalPlaybackActive, options: [.new]) { [weak self] _, _ in
        DispatchQueue.main.async {
          guard let self else { return }
          emit("active", self.player.isExternalPlaybackActive)
          self.target = nil
          self.apply(force: true)
        }
      })
    Thread.detachNewThread {
      while let line = readLine() {
        guard let command = try? JSONDecoder().decode(Command.self, from: Data(line.utf8))
        else { continue }
        DispatchQueue.main.async { self.handle(command) }
      }
      // The app closed the pipe or is gone.
      exit(0)
    }
    emit("ready")
  }

  func handle(_ c: Command) {
    switch c.cmd {
    case "load": load(c.path)
    case "sync":
      last = c
      apply(force: c.seek ?? false)
    case "pick": pick(c)
    default: break
    }
  }

  func load(_ next: String?) {
    guard next != path else { return }
    path = next
    itemObserver = nil
    last = nil
    target = nil
    guard let next else {
      player.replaceCurrentItem(with: nil)
      return
    }
    let item = AVPlayerItem(url: URL(fileURLWithPath: next))
    item.audioTimePitchAlgorithm = .timeDomain
    itemObserver = item.observe(\.status, options: [.new]) { [weak self] item, _ in
      DispatchQueue.main.async {
        guard let self, item === self.player.currentItem else { return }
        if item.status == .failed { emit("failed") }
        if item.status == .readyToPlay { self.apply(force: true) }
      }
    }
    player.replaceCurrentItem(with: item)
  }

  func apply(force: Bool) {
    guard let c = last, let time = c.time, let item = player.currentItem,
      item.status == .readyToPlay
    else { return }
    let active = player.isExternalPlaybackActive
    // Never heard on this computer: there the app's own player has the sound.
    player.isMuted = !active || (c.muted ?? false)
    player.volume = Float(c.volume ?? 1)
    let rate = Float(c.rate ?? 0)
    let drift = abs(player.currentTime().seconds - time)
    if rate == 0 {
      if player.rate != 0 { player.pause() }
      if drift > 0.02 { seek(time) }
      return
    }
    // AirPlay buffers, so small differences are normal and each seek is visible.
    if force
      || (drift > max(1, Double(rate)) && Date().timeIntervalSince(corrected) > 4)
    {
      corrected = Date()
      if drift > 0.1 { seek(time) }
    }
    if player.rate != rate { player.rate = rate }
  }

  /// One seek at a time, then the newest: held keys must not queue up on the TV.
  func seek(_ time: Double) {
    target = time
    if seeking { return }
    seeking = true
    target = nil
    player.seek(
      to: CMTime(seconds: time, preferredTimescale: 60000), toleranceBefore: .zero,
      toleranceAfter: .zero
    ) { [weak self] _ in
      DispatchQueue.main.async {
        guard let self else { return }
        self.seeking = false
        if let next = self.target { self.seek(next) }
      }
    }
  }

  func pick(_ c: Command) {
    let height = NSScreen.screens.first?.frame.height ?? 0
    let w = c.width ?? 28, h = c.height ?? 28
    panel.setFrame(
      NSRect(x: c.x ?? 0, y: height - (c.y ?? 0) - h, width: w, height: h), display: true)
    layer.frame = panel.contentView!.bounds
    NSApp.activate(ignoringOtherApps: true)
    panel.makeKeyAndOrderFront(nil)
    func button(_ view: NSView) -> NSButton? {
      (view as? NSButton) ?? view.subviews.lazy.compactMap(button).first
    }
    DispatchQueue.main.async {
      if let b = button(self.picker) { b.performClick(nil) } else { emit("failed") }
    }
  }

  func routePickerViewWillBeginPresentingRoutes(_: AVRoutePickerView) { emit("picker", true) }
  func routePickerViewDidEndPresentingRoutes(_: AVRoutePickerView) { emit("picker", false) }
}

final class KeyPanel: NSPanel {
  override var canBecomeKey: Bool { true }
}

// The app may go away first; its closed pipe must not raise a signal.
signal(SIGPIPE, SIG_IGN)
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = AirPlay()
app.delegate = delegate
app.run()
