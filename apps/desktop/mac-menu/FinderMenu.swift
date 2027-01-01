// Flitdrop dans le clic droit du Finder, au premier niveau.
//
// L'extension vit dans un bac à sable et ne parle à personne : elle lit la
// liste des appareils écrite par l'app (~/.flitdrop/menu/liste.json) et y
// dépose la demande (envoi-….json). L'app fait le reste.
import Cocoa
import FinderSync

struct Device: Decodable { var id: String; var name: String; var kind: String }
struct Listing: Decodable { var title: String; var sendTo: String; var devices: [Device] }

@objc(FinderMenu) final class FinderMenu: FIFinderSync {
    private static let folder: URL = {
        // dossier personnel réel, pas celui du bac à sable
        let home = getpwuid(getuid()).flatMap { String(cString: $0.pointee.pw_dir) } ?? NSHomeDirectory()
        return URL(fileURLWithPath: home).appendingPathComponent(".flitdrop/menu", isDirectory: true)
    }()
    private var shown: [Device] = []

    override init() {
        super.init()
        FIFinderSyncController.default().directoryURLs = [URL(fileURLWithPath: "/")]
    }

    private var listing: Listing {
        (try? Data(contentsOf: Self.folder.appendingPathComponent("liste.json"))).flatMap { try? JSONDecoder().decode(Listing.self, from: $0) }
            ?? Listing(title: "Flitdrop", sendTo: "Flitdrop: %@", devices: [])
    }

    override func menu(for kind: FIMenuKind) -> NSMenu? {
        guard kind == .contextualMenuForItems, !(FIFinderSyncController.default().selectedItemURLs() ?? []).isEmpty else { return nil }
        let l = listing
        shown = l.devices
        let menu = NSMenu()
        func item(_ title: String, _ tag: Int, _ symbol: String) -> NSMenuItem {
            let i = NSMenuItem(title: title, action: #selector(send(_:)), keyEquivalent: "")
            i.tag = tag
            i.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
            return i
        }
        func symbol(_ k: String) -> String { k == "phone" ? "iphone" : k == "tablet" ? "ipad" : "desktopcomputer" }
        switch l.devices.count {
        case 0: menu.addItem(item(l.title, -1, "arrow.up.circle.fill"))
        case 1: menu.addItem(item(l.sendTo.replacingOccurrences(of: "%@", with: l.devices[0].name), 0, symbol(l.devices[0].kind)))
        default:
            let top = NSMenuItem(title: l.title, action: nil, keyEquivalent: "")
            top.image = NSImage(systemSymbolName: "arrow.up.circle.fill", accessibilityDescription: nil)
            let sub = NSMenu()
            for (n, d) in l.devices.enumerated() { sub.addItem(item(d.name, n, symbol(d.kind))) }
            top.submenu = sub
            menu.addItem(top)
        }
        return menu
    }

    @objc func send(_ sender: NSMenuItem) {
        let paths = (FIFinderSyncController.default().selectedItemURLs() ?? []).map(\.path)
        guard !paths.isEmpty else { return }
        var ask: [String: Any] = ["paths": paths]
        if sender.tag >= 0, sender.tag < shown.count { ask["to"] = shown[sender.tag].id }
        guard let d = try? JSONSerialization.data(withJSONObject: ask) else { return }
        try? FileManager.default.createDirectory(at: Self.folder, withIntermediateDirectories: true)
        try? d.write(to: Self.folder.appendingPathComponent("envoi-\(UUID().uuidString).json"), options: .atomic)
        // app fermée : elle s'ouvre et trouve la demande
        var app = Bundle.main.bundleURL
        for _ in 0..<3 { app.deleteLastPathComponent() }
        if NSRunningApplication.runningApplications(withBundleIdentifier: "app.flitdrop.desktop").isEmpty {
            let c = NSWorkspace.OpenConfiguration()
            c.activates = false
            NSWorkspace.shared.openApplication(at: app, configuration: c)
        }
    }
}
