// Réception : tant que l'app est ouverte, ce que l'ordinateur envoie arrive
// tout seul, reprend après une coupure et se range au bon endroit.
import Foundation
import Observation
import Photos
import QuickLookThumbnailing
import UIKit

struct Received: Codable, Identifiable, Equatable {
    var id: String
    var pc: String
    var name: String
    var mime = ""
    var size = 0
    var text: String?
    var path: String?
    var photos = false
    var seenVideo: Bool?
    var date = Date()
    var url: URL? {
        guard let path else { return nil }
        let u = (photos ? Inbox.previews : Inbox.files).appending(path: path)
        return FileManager.default.fileExists(atPath: u.path) ? u : nil
    }
    var thumb: URL { Group.dir("vignettes").appending(path: id + ".jpg") }
}

/// Lit les trames scellées au fil de l'eau : 4 octets de longueur, puis un
/// bloc chiffré. Jamais plus de quelques Mo en mémoire.
final class Download: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    static let frame = 4 * 1024 * 1024
    private let key: Data, device: String, item: String
    private var index: Int
    private let out: FileHandle
    private let onBytes: @Sendable (Int) -> Void
    private var buf = Data(), refusal = Data(), status = 0
    private var failure: Error?
    private var done: CheckedContinuation<Void, Error>?

    init(key: Data, device: String, item: String, from: Int, out: FileHandle, onBytes: @escaping @Sendable (Int) -> Void) {
        self.key = key; self.device = device; self.item = item; index = from; self.out = out; self.onBytes = onBytes
    }

    func run(_ r: URLRequest) async throws {
        let q = OperationQueue()
        q.maxConcurrentOperationCount = 1
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 30
        c.timeoutIntervalForResource = 24 * 3600
        let s = URLSession(configuration: c, delegate: self, delegateQueue: q)
        defer { s.finishTasksAndInvalidate() }
        let task = s.dataTask(with: r)
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { k in
                q.addOperation { self.done = k; task.resume() }
            }
        } onCancel: { task.cancel() }
    }

    func urlSession(_ s: URLSession, dataTask: URLSessionDataTask, didReceive res: URLResponse) async -> URLSession.ResponseDisposition {
        status = (res as? HTTPURLResponse)?.statusCode ?? 0
        return .allow
    }

    func urlSession(_ s: URLSession, dataTask: URLSessionDataTask, didReceive d: Data) {
        guard status == 200 else { if refusal.count < 4096 { refusal.append(d) }; return }
        buf.append(d)
        do {
            while buf.count >= 4 {
                let len = buf.prefix(4).reduce(0) { $0 << 8 | Int($1) }
                guard len >= WD.overhead, len <= Self.frame + WD.overhead else { throw LinkError(code: "incomplete") }
                guard buf.count >= 4 + len else { return }
                let a = buf.startIndex + 4
                let plain = try XChaCha.open(key, buf[a..<a + len], aad: WD.aad(device, "dl", "\(item)|\(index)"))
                try out.write(contentsOf: plain)
                index += 1
                onBytes(plain.count)
                buf = Data(buf[(a + len)...])
            }
        } catch {
            failure = (error as NSError).code == NSFileWriteOutOfSpaceError ? LinkError(code: "noSpace") : error
            dataTask.cancel()
        }
    }

    func urlSession(_ s: URLSession, task: URLSessionTask, didCompleteWithError e: Error?) {
        let j = (try? JSONSerialization.jsonObject(with: refusal)) as? [String: Any]
        if let failure { done?.resume(throwing: failure) }
        else if e != nil { done?.resume(throwing: LinkError.unreachable) }
        else if status != 200 { done?.resume(throwing: LinkError(code: j?["code"] as? String ?? "internal", status: status)) }
        else if !buf.isEmpty { done?.resume(throwing: LinkError(code: "incomplete")) }
        else { done?.resume() }
        done = nil
    }
}

@MainActor @Observable final class Inbox {
    static let shared = Inbox()
    nonisolated static let files = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
    nonisolated static let previews: URL = {
        let u = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appending(path: "apercus")
        try? FileManager.default.createDirectory(at: u, withIntermediateDirectories: true)
        return u
    }()
    enum Presence { case looking, ready, away }
    struct Coming: Identifiable, Equatable { var id: String; var name: String; var mime: String; var size: Int; var got: Int }

    private(set) var items: [Received] = []
    private(set) var coming: [Coming] = []
    private(set) var presence: [String: Presence] = [:]
    /// dernier arrivé, pour l'animation
    private(set) var latest: String?
    @ObservationIgnored private var loops: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var seen: Set<String> = []
    @ObservationIgnored private var strikes: [String: Int] = [:]
    private static let log = Group.root.appending(path: "recus.json")

    private struct Item: Decodable { var id: String; var kind: String; var name: String?; var size: Int?; var mime: String?; var text: String?; var tag: String? }
    private struct List: Decodable { var unchanged: Bool?; var v: String?; var items: [Item]? }
    private struct Ok: Decodable { var ok: Bool? }

    private init() {
        items = (try? Data(contentsOf: Self.log)).flatMap { try? JSONDecoder().decode([Received].self, from: $0) } ?? []
        seen = Set(Group.defaults.stringArray(forKey: "seen") ?? [])
    }

    private func save() {
        _ = Group.dir("")
        try? JSONEncoder().encode(items).write(to: Self.log, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        Group.defaults.set(Array(seen.suffix(400)), forKey: "seen")
    }

    func open() {
        let pcs = PCStore.all()
        for id in Set(loops.keys).subtracting(pcs.map(\.id)) { loops.removeValue(forKey: id)?.cancel() }
        for pc in pcs where loops[pc.id] == nil {
            if presence[pc.id] != .ready { presence[pc.id] = .looking }
            loops[pc.id] = Task { await self.listen(pc.id) }
        }
    }

    func close() {
        loops.values.forEach { $0.cancel() }
        loops = [:]
        coming = []
    }

    private func listen(_ pc: String) async {
        let link = Link.to(pc)
        var v: String?
        var misses = 0
        await link.lost()
        while !Task.isCancelled {
            do {
                var ask: [String: Any] = [:]
                if let v { ask["since"] = v }
                let l: List = try await link.call("outbox", "/api/phone/outbox", ask, timeout: 8)
                presence[pc] = .ready
                misses = 0
                var complete = true
                for i in (l.items ?? []).reversed() where !seen.contains(i.id) {
                    if Task.isCancelled { return }
                    if await !take(i, pc) { complete = false }
                }
                // une arrivée ratée sera retentée : on redemande la liste
                v = complete ? l.v ?? v : nil
                try await Task.sleep(for: .seconds(2))
            } catch is CancellationError {
                return
            } catch {
                if Task.isCancelled { return }
                misses += 1
                if misses > 1 || presence[pc] != .ready { presence[pc] = .away }
                try? await Patience.wait(min(8, Double(misses) * 1.5))
            }
        }
    }

    private func take(_ i: Item, _ pc: String) async -> Bool {
        if i.kind == "text" {
            guard let s = i.text else { return true }
            let r = Received(id: i.id, pc: pc, name: String(s.prefix(200)), text: s)
            arrived(r)
            Task { await video(r) }
            return true
        }
        guard let size = i.size, let raw = i.name else { return true }
        let name = (raw as NSString).lastPathComponent.replacingOccurrences(of: "/", with: "-")
        let free = (try? Self.files.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]).volumeAvailableCapacityForImportantUsage) ?? .max
        guard Int64(size) + 200_000_000 < free else { return give(i.id) }
        do {
            coming.append(Coming(id: i.id, name: name, mime: i.mime ?? "", size: size, got: 0))
            defer { coming.removeAll { $0.id == i.id } }
            let file = try await fetch(i, size, pc)
            let (path, photos) = try await shelve(file, name, i.mime ?? "")
            let r = Received(id: i.id, pc: pc, name: name, mime: i.mime ?? "", size: size, path: path, photos: photos)
            await thumbnail(r)
            arrived(r)
            let _: Ok? = try? await Link.to(pc).call("report", "/api/phone/report", ["event": "transfer_ok", "direction": "pc_to_phone", "itemId": i.id])
            return true
        } catch {
            return give(i.id)
        }
    }

    /// Cinq échecs pour de bon : on n'insiste plus jusqu'à la prochaine ouverture.
    private func give(_ id: String) -> Bool {
        strikes[id, default: 0] += 1
        return strikes[id]! >= 5
    }

    private func fetch(_ i: Item, _ size: Int, _ pc: String) async throws -> URL {
        let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appending(path: "arrivees")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let part = dir.appending(path: "\(i.id).\(i.tag ?? "0").part")
        let fm = FileManager.default
        for attempt in 0..<6 {
            let (me, host) = try await Link.to(pc).target()
            guard let key = Data(b64u: me.key), var r = Net.request(host, "/api/phone/outbox/\(i.id)/download", device: me.id, timeout: 30) else { throw LinkError.unreachable }
            if !fm.fileExists(atPath: part.path) { fm.createFile(atPath: part.path, contents: nil) }
            let h = try FileHandle(forUpdating: part)
            defer { try? h.close() }
            var have = Int(try h.seekToEnd())
            let can = me.features.contains("dlresume") && i.tag != nil
            have = can ? have / Download.frame * Download.frame : 0
            try h.truncate(atOffset: UInt64(have))
            try h.seek(toOffset: UInt64(have))
            progress(i.id, have, set: true)
            if have < size || size == 0 {
                var ask: [String: Any] = ["itemId": i.id, "ts": Int(Date().timeIntervalSince1970 * 1000), "jti": Data.random(12).b64u]
                if can { ask["from"] = have / Download.frame; ask["tag"] = i.tag }
                r.httpBody = try JSONSerialization.data(withJSONObject: ["p": XChaCha.seal(key, JSONSerialization.data(withJSONObject: ask), aad: WD.aad(me.id, "download")).b64u])
                let d = Download(key: key, device: me.id, item: i.id, from: have / Download.frame, out: h) { n in Task { @MainActor in Inbox.shared.progress(i.id, n) } }
                do { try await d.run(r) } catch let e as LinkError where e.code == "unreachable" && attempt < 5 {
                    // coupure : on garde ce qui est arrivé
                    await Link.to(pc).lost()
                    try await Patience.wait(Double(attempt + 1))
                    continue
                } catch let e as LinkError {
                    if e.code == "fileChanged" || e.code == "incomplete" { try? fm.removeItem(at: part) }
                    throw e
                }
            }
            guard Int(try h.seekToEnd()) == size else { try? fm.removeItem(at: part); throw LinkError(code: "incomplete") }
            return part
        }
        throw LinkError.unreachable
    }

    private func progress(_ id: String, _ n: Int, set: Bool = false) {
        guard let k = coming.firstIndex(where: { $0.id == id }) else { return }
        coming[k].got = set ? n : coming[k].got + n
    }

    /// Photos et vidéos dans Photos (si la personne le veut), le reste dans le
    /// dossier Flitdrop de l'app Fichiers.
    private func shelve(_ file: URL, _ name: String, _ mime: String) async throws -> (String, Bool) {
        let art = kindArt(name, mime)
        if Group.defaults.object(forKey: "toPhotos") as? Bool ?? true, art == "f-photo" || art == "f-video",
           await PHPhotoLibrary.requestAuthorization(for: .addOnly) == .authorized {
            let u = Self.free(name, in: Self.previews)
            try FileManager.default.moveItem(at: file, to: u)
            do {
                try await PHPhotoLibrary.shared().performChanges {
                    let q = PHAssetCreationRequest.forAsset()
                    let o = PHAssetResourceCreationOptions()
                    o.originalFilename = name
                    q.addResource(with: art == "f-photo" ? .photo : .video, fileURL: u, options: o)
                }
                return (u.lastPathComponent, true)
            } catch {
                // format que Photos ne lit pas : dans Fichiers, sans rien perdre
                let v = Self.free(name, in: Self.files)
                try FileManager.default.moveItem(at: u, to: v)
                return (v.lastPathComponent, false)
            }
        }
        let u = Self.free(name, in: Self.files)
        try FileManager.default.moveItem(at: file, to: u)
        return (u.lastPathComponent, false)
    }

    private static func free(_ name: String, in dir: URL) -> URL {
        let base = (name as NSString).deletingPathExtension, ext = (name as NSString).pathExtension
        var u = dir.appending(path: name), n = 2
        while FileManager.default.fileExists(atPath: u.path) {
            u = dir.appending(path: "\(base) (\(n))" + (ext.isEmpty ? "" : ".\(ext)"))
            n += 1
        }
        return u
    }

    /// Lien YouTube : le titre et l'image de la vidéo, demandés à YouTube. Sans
    /// réponse, le lien reste tel quel.
    private func video(_ r: Received) async {
        guard let s = r.text, let id = Self.youtube(s) else { return }
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 5
        let net = URLSession(configuration: c)
        defer { net.finishTasksAndInvalidate() }
        struct About: Decodable { var title: String }
        guard let about = URL(string: "https://www.youtube.com/oembed?format=json&url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3D\(id)"),
              let picture = URL(string: "https://i.ytimg.com/vi/\(id)/mqdefault.jpg") else { return }
        if let (d, a) = try? await net.data(from: picture), (a as? HTTPURLResponse)?.statusCode == 200, d.count < 1_000_000, UIImage(data: d) != nil { try? d.write(to: r.thumb) }
        let title = (try? await net.data(from: about)).flatMap { try? JSONDecoder().decode(About.self, from: $0.0) }?.title
        guard let k = items.firstIndex(where: { $0.id == r.id }) else { return }
        items[k].name = title.map { String($0.prefix(200)) } ?? r.name
        items[k].seenVideo = true
        save()
    }

    static func youtube(_ s: String) -> String? {
        guard s.count < 300, !s.contains(where: \.isWhitespace), let u = URLComponents(string: s), u.scheme == "https" || u.scheme == "http",
              var host = u.host?.lowercased() else { return nil }
        for p in ["www.", "m.", "music."] where host.hasPrefix(p) { host.removeFirst(p.count) }
        let parts = u.path.split(separator: "/").map(String.init)
        var id: String?
        if host == "youtu.be" { id = parts.first }
        else if host == "youtube.com" {
            if parts.first == "watch" { id = u.queryItems?.first { $0.name == "v" }?.value }
            else if let f = parts.first, ["shorts", "live", "embed"].contains(f), parts.count > 1 { id = parts[1] }
        }
        guard let id, id.count == 11, id.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }) else { return nil }
        return id
    }

    private func thumbnail(_ r: Received) async {
        // un texte ou un tableur en miniature n'est qu'un carré blanc : l'objet suffit
        guard let u = r.url, ["f-photo", "f-video", "f-pdf"].contains(kindArt(r.name, r.mime)) else { return }
        let q = QLThumbnailGenerator.Request(fileAt: u, size: .init(width: 88, height: 88), scale: 3, representationTypes: .thumbnail)
        if let t = try? await QLThumbnailGenerator.shared.generateBestRepresentation(for: q) {
            try? t.uiImage.jpegData(compressionQuality: 0.8)?.write(to: r.thumb)
        }
    }

    private func arrived(_ r: Received) {
        seen.insert(r.id)
        items.insert(r, at: 0)
        if items.count > 100 { items.removeLast(items.count - 100) }
        latest = r.id
        save()
        if Group.defaults.object(forKey: "haptics") as? Bool ?? true { UINotificationFeedbackGenerator().notificationOccurred(.success) }
    }

    func remove(_ r: Received) {
        if let u = r.url { try? FileManager.default.removeItem(at: u) }
        try? FileManager.default.removeItem(at: r.thumb)
        items.removeAll { $0.id == r.id }
        save()
    }
}
