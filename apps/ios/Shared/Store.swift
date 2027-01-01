// Les ordinateurs reliés (trousseau, partagé avec le menu Partager) et les
// envois en cours (dossier commun à l'app et au menu Partager).
import Foundation
import Security

struct PC: Codable, Identifiable, Equatable, Hashable {
    var id: String
    var key: String
    var instance: String
    var hosts: [String]
    var name = ""
    var platform = ""
    var features: [String] = []
    var art: String { ["mac", "windows", "linux"].contains(platform) ? platform : "windows" }
}

enum Group {
    static let id = "group.app.flitdrop"
    static let root: URL = {
        let u = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: id)
            ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return u.appending(path: "Flitdrop", directoryHint: .isDirectory)
    }()
    static let defaults = UserDefaults(suiteName: id) ?? .standard
    static func dir(_ name: String) -> URL {
        let u = root.appending(path: name, directoryHint: .isDirectory)
        try? FileManager.default.createDirectory(at: u, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        return u
    }
}

/// Chaque ordinateur est un élément du trousseau. Jamais dans une sauvegarde
/// d'un autre appareil, lisible écran verrouillé (un envoi continue).
enum PCStore {
    private static let service = "app.flitdrop.pc"
    static let changed = Notification.Name("flitdrop.pcs")

    private static func query(_ id: String? = nil) -> [CFString: Any] {
        var q: [CFString: Any] = [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecUseDataProtectionKeychain: true]
        if let id { q[kSecAttrAccount] = id }
        return q
    }

    static func all() -> [PC] {
        var q = query()
        q[kSecReturnData] = true
        q[kSecReturnAttributes] = true
        q[kSecMatchLimit] = kSecMatchLimitAll
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let rows = out as? [[CFString: Any]] else { return [] }
        return rows
            .sorted { ($0[kSecAttrCreationDate] as? Date ?? .distantPast) < ($1[kSecAttrCreationDate] as? Date ?? .distantPast) }
            .compactMap { ($0[kSecValueData] as? Data).flatMap { try? JSONDecoder().decode(PC.self, from: $0) } }
    }

    static func get(_ id: String) -> PC? { all().first { $0.id == id } }

    @discardableResult
    static func save(_ pc: PC) -> Bool {
        guard let data = try? JSONEncoder().encode(pc) else { return false }
        var st = SecItemUpdate(query(pc.id) as CFDictionary, [kSecValueData: data] as CFDictionary)
        if st == errSecItemNotFound {
            var q = query(pc.id)
            q[kSecValueData] = data
            q[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            st = SecItemAdd(q as CFDictionary, nil)
        }
        if st == errSecSuccess { NotificationCenter.default.post(name: changed, object: nil) }
        return st == errSecSuccess
    }

    static func remove(_ id: String) {
        SecItemDelete(query(id) as CFDictionary)
        NotificationCenter.default.post(name: changed, object: nil)
    }

    /// Dernier ordinateur utilisé, proposé d'abord.
    static var last: String? {
        get { Group.defaults.string(forKey: "lastPC") }
        set { Group.defaults.set(newValue, forKey: "lastPC") }
    }
}

struct OutFile: Codable, Identifiable, Equatable {
    var id = UUID().uuidString
    var name: String
    var mime: String
    var size: Int
    var modified: Double
    /// même fichier, même empreinte : l'ordinateur reprend où il en était
    var resume: String
    var transfer: String?
    var have: Set<Int> = []
    var done = false
    var error: String?
    var chunks: Int { (size + Job.chunk - 1) / Job.chunk }
    var sent: Int { done ? size : min(size, have.reduce(0) { $0 + min(Job.chunk, size - $1 * Job.chunk) }) }
}

struct Job: Codable, Identifiable, Equatable {
    static let chunk = 4 * 1024 * 1024
    var id = UUID().uuidString
    var pc: String
    var files: [OutFile] = []
    var texts: [String] = []
    var created = Date()
    /// qui s'en occupe en ce moment (app ou menu Partager), et quand il l'a dit
    var owner = ""
    var beat = Date.distantPast
    var finished: Bool { texts.isEmpty && files.allSatisfy { $0.done || $0.error != nil } }
    var total: Int { files.reduce(0) { $0 + $1.size } }
    var sent: Int { files.reduce(0) { $0 + $1.sent } }
    var folder: URL { Group.dir("envois/\(id)") }
    func url(_ f: OutFile) -> URL { folder.appending(path: f.id) }
}

/// Un fichier par envoi : rien ne se perd si l'app est fermée en route.
enum JobStore {
    private static let lock = NSLock()
    private static var dir: URL { Group.dir("file") }
    private static func file(_ id: String) -> URL { dir.appending(path: id + ".json") }

    static func save(_ j: Job) {
        lock.withLock {
            guard let d = try? JSONEncoder().encode(j) else { return }
            try? d.write(to: file(j.id), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        }
    }
    static func get(_ id: String) -> Job? {
        lock.withLock { (try? Data(contentsOf: file(id))).flatMap { try? JSONDecoder().decode(Job.self, from: $0) } }
    }
    static func remove(_ j: Job) {
        lock.withLock {
            try? FileManager.default.removeItem(at: file(j.id))
            try? FileManager.default.removeItem(at: j.folder)
        }
    }
    static func pending() -> [Job] {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
        return names.compactMap { get(String($0.dropLast(5))) }.sorted { $0.created < $1.created }
    }
    /// Envois abandonnés depuis trois jours : la place est rendue.
    static func clean() {
        for j in pending() where j.created < Date().addingTimeInterval(-3 * 86400) { remove(j) }
        let live = Set(pending().map(\.id))
        let root = Group.dir("envois")
        for n in (try? FileManager.default.contentsOfDirectory(atPath: root.path)) ?? [] where !live.contains(n) {
            let u = root.appending(path: n)
            let age = (try? u.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            if age < Date().addingTimeInterval(-3600) { try? FileManager.default.removeItem(at: u) }
        }
    }
}
