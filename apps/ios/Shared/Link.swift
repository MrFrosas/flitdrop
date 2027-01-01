// Conversation chiffrée avec un ordinateur relié (voir packages/core/src/peer.ts).
import Foundation
import UIKit

struct LinkError: Error, Equatable {
    var code: String
    var status = 0
    var fatal: Bool { ["deviceUnknown", "authRefused", "wrongPc", "pairingExpired"].contains(code) }
    static let unreachable = LinkError(code: "unreachable")
}

enum Net {
    /// Requêtes directes sur le réseau local : ni cache, ni cookies.
    static let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.httpMaximumConnectionsPerHost = 8
        c.timeoutIntervalForRequest = 60
        c.timeoutIntervalForResource = 24 * 3600
        c.urlCache = nil
        c.httpCookieStorage = nil
        c.waitsForConnectivity = false
        return URLSession(configuration: c)
    }()

    static func request(_ host: String, _ path: String, device: String? = nil, timeout: TimeInterval) -> URLRequest? {
        guard let u = URL(string: "http://\(host)\(path)") else { return nil }
        var r = URLRequest(url: u, timeoutInterval: timeout)
        r.httpMethod = "POST"
        r.setValue("application/json", forHTTPHeaderField: "content-type")
        if let device { r.setValue(device, forHTTPHeaderField: "x-wd-device") }
        return r
    }

    /// Réseau local seulement : un QR code piégé ne fait pas appeler un site.
    static func isLocal(_ host: String) -> Bool {
        guard let i = host.lastIndex(of: ":"), let port = Int(host[host.index(after: i)...]), (1...65535).contains(port) else { return false }
        let h = String(host[..<i])
        let p = h.split(separator: ".", omittingEmptySubsequences: false).map { Int($0) }
        if p.count == 4, p.allSatisfy({ $0 != nil && (0...255).contains($0!) }) {
            let a = p[0]!, b = p[1]!
            return a == 10 || a == 127 || (a == 192 && b == 168) || (a == 172 && (16...31).contains(b)) || (a == 169 && b == 254) || (a == 100 && (64...127).contains(b))
        }
        return h.range(of: #"^[A-Za-z0-9-]{1,63}(\.local)?$"#, options: .regularExpression) != nil
    }
}

struct Hello: Decodable {
    var desktopName: String?
    var platform: String?
    var instanceId: String?
    var newKey: String?
    var hosts: [String]?
    var features: [String]?
    var maxFileMB: Int?
}

/// Un ordinateur relié. Toutes les adresses connues sont essayées presque en
/// même temps : celle qui répond et que notre clé ouvre est la bonne.
actor Link {
    private static var cache: [String: Link] = [:]
    private static let lock = NSLock()
    static func to(_ id: String) -> Link {
        lock.withLock {
            if let l = cache[id] { return l }
            let l = Link(id)
            cache[id] = l
            return l
        }
    }

    let id: String
    private var live: String?
    private var greeting: Task<PC, Error>?
    /// ancien lien vers la même machine : l'ordinateur remplace au lieu d'ajouter
    private var previous: PC?

    private init(_ id: String) { self.id = id }

    static func deviceInfo() async -> (label: String, platform: String, hw: String) {
        await MainActor.run {
            let pad = UIDevice.current.userInterfaceIdiom == .pad
            let b = UIScreen.main.bounds.size, s = UIScreen.main.scale
            let v = UIDevice.current.systemVersion.split(separator: ".")
            return (pad ? "iPad" : "iPhone", pad ? "ipad" : "iphone",
                    "\(Int(min(b.width, b.height)))x\(Int(max(b.width, b.height)))@\(Int(s))|\(v.first ?? "0").\(v.dropFirst().first ?? "0")")
        }
    }

    private func pc() throws -> PC {
        guard let p = PCStore.get(id) else { throw LinkError(code: "deviceUnknown", status: 403) }
        return p
    }

    private func exchange<T: Decodable>(_ pc: PC, _ host: String, _ purpose: String, _ path: String, _ body: [String: Any], _ timeout: TimeInterval) async throws -> T {
        guard let key = Data(b64u: pc.key), var r = Net.request(host, path, device: pc.id, timeout: timeout) else { throw LinkError.unreachable }
        var o = body
        o["ts"] = Int(Date().timeIntervalSince1970 * 1000)
        o["jti"] = Data.random(12).b64u
        let p = try XChaCha.seal(key, JSONSerialization.data(withJSONObject: o), aad: WD.aad(pc.id, purpose)).b64u
        r.httpBody = try JSONSerialization.data(withJSONObject: ["p": p])
        let data: Data, res: URLResponse
        do { (data, res) = try await Net.session.data(for: r) } catch is CancellationError { throw CancellationError() } catch { throw LinkError.unreachable }
        let status = (res as? HTTPURLResponse)?.statusCode ?? 0
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        guard status == 200 else {
            throw LinkError(code: json["code"] as? String ?? (json["error"] as? String == "daily_limit" ? "dailyLimit" : "internal"), status: status)
        }
        // une réponse que notre clé n'ouvre pas vient d'une autre machine
        guard let b64 = json["p"] as? String, let box = Data(b64u: b64),
              let plain = try? XChaCha.open(key, box, aad: WD.aad(pc.id, purpose + ":res")) else { throw LinkError.unreachable }
        return try JSONDecoder().decode(T.self, from: plain)
    }

    /// Trouve l'ordinateur et se présente. Plusieurs demandes en même temps
    /// n'en font qu'une.
    @discardableResult
    func connect(force: Bool = false) async throws -> PC {
        if !force, live != nil { return try pc() }
        if let g = greeting { return try await g.value }
        let t = Task { try await self.greet() }
        greeting = t
        defer { greeting = nil }
        return try await t.value
    }

    func replacing(_ old: PC?) { previous = old }

    private func greet() async throws -> PC {
        var me = try pc()
        let info = await Self.deviceInfo()
        var intro: [String: Any] = ["deviceLabel": info.label, "platform": info.platform, "hw": info.hw]
        if let o = previous, let k = Data(b64u: o.key),
           let d = try? JSONSerialization.data(withJSONObject: ["id": me.id, "ts": Int(Date().timeIntervalSince1970 * 1000), "jti": Data.random(12).b64u]),
           let proof = try? XChaCha.seal(k, d, aad: WD.aad(o.id, "replace")) {
            intro["prev"] = ["id": o.id, "proof": proof.b64u]
        }
        let body = intro
        let hosts = Array(me.hosts.filter(Net.isLocal).prefix(8))
        guard !hosts.isEmpty else { throw LinkError.unreachable }
        let snapshot = me
        let (host, h): (String, Hello) = try await withThrowingTaskGroup(of: Result<(String, Hello), LinkError>.self) { g in
            for (i, host) in hosts.enumerated() {
                g.addTask {
                    try await Task.sleep(for: .milliseconds(i * 180))
                    do {
                        let h: Hello = try await self.exchange(snapshot, host, "hello", "/api/phone/hello", body, 6)
                        // un autre ordinateur répond à cette adresse
                        guard h.instanceId == snapshot.instance else { return .failure(.unreachable) }
                        return .success((host, h))
                    } catch let e as LinkError { return .failure(e) }
                }
            }
            var worst = LinkError.unreachable
            while let r = try await g.next() {
                switch r {
                case .success(let ok):
                    g.cancelAll()
                    return ok
                case .failure(let e): if e.fatal { worst = e }
                }
            }
            throw worst
        }
        live = host
        me.name = h.desktopName ?? me.name
        me.platform = h.platform ?? me.platform
        me.features = h.features ?? []
        var seen = Set<String>()
        me.hosts = ([host] + (h.hosts ?? []) + me.hosts).filter { Net.isLocal($0) && seen.insert($0).inserted }
        me.hosts = Array(me.hosts.prefix(8))
        // clé de session : enregistrée AVANT de servir, sinon le lien serait perdu
        if let k = h.newKey, Data(b64u: k)?.count == 32 { me.key = k }
        if me != snapshot, !PCStore.save(me) { throw LinkError(code: "storage") }
        return me
    }

    /// Requête chiffrée ; l'adresse est retrouvée si elle a changé.
    func call<T: Decodable>(_ purpose: String, _ path: String, _ body: [String: Any], timeout: TimeInterval = 15) async throws -> T {
        for attempt in 0..<2 {
            let me = try await connect(force: attempt > 0)
            guard let host = live else { throw LinkError.unreachable }
            do {
                return try await exchange(me, host, purpose, path, body, timeout)
            } catch let e as LinkError where e.code == "unreachable" && attempt == 0 {
                live = nil
            }
        }
        throw LinkError.unreachable
    }

    func lost() { live = nil }
    func target() async throws -> (PC, String) {
        let me = try await connect()
        guard let live else { throw LinkError.unreachable }
        return (me, live)
    }
}

/// Première rencontre : QR code ou code à 6 chiffres.
enum Pairing {
    /// `http://ip:port/s/#id.clé.identité`
    static func parse(_ s: String) -> PC? {
        guard let u = URLComponents(string: s.trimmingCharacters(in: .whitespacesAndNewlines)), let h = u.host, u.path.hasPrefix("/s"), let f = u.fragment else { return nil }
        let p = f.split(separator: ".").map(String.init)
        let host = "\(h):\(u.port ?? 80)"
        guard p.count >= 3, Data(b64u: p[1])?.count == 32, p[0].range(of: #"^[A-Za-z0-9_-]{6,40}$"#, options: .regularExpression) != nil, Net.isLocal(host) else { return nil }
        return PC(id: p[0], key: p[1], instance: p[2], hosts: [host])
    }

    static func claim(code: String, host: String) async throws -> PC {
        struct Reply: Decodable { var pub: String?; var p: String?; var code: String? }
        struct Found: Decodable { var id: String; var keyB64: String; var instanceId: String }
        guard Net.isLocal(host), var r = Net.request(host, "/api/pair/code", timeout: 8) else { throw LinkError.unreachable }
        let hs = CodeHandshake()
        r.httpBody = try JSONEncoder().encode(["code": code, "pub": hs.pub])
        guard let (d, res) = try? await Net.session.data(for: r) else { throw LinkError.unreachable }
        let status = (res as? HTTPURLResponse)?.statusCode ?? 0
        let j = try? JSONDecoder().decode(Reply.self, from: d)
        if status == 429 { throw LinkError(code: "tooManyTries", status: 429) }
        if status == 404 { throw LinkError(code: "pairCodeWrong", status: 404) }
        guard status == 200, let pub = j?.pub, let p = j?.p, let plain = try? hs.open(code: code, pcPub: pub, sealed: p) else { throw LinkError.unreachable }
        let f = try JSONDecoder().decode(Found.self, from: plain)
        return PC(id: f.id, key: f.keyB64, instance: f.instanceId, hosts: [host])
    }

    /// Enregistre, se présente, et remplace un ancien lien vers la même machine.
    static func finish(_ fresh: PC) async throws -> PC {
        let old = PCStore.all().filter { $0.instance == fresh.instance && $0.id != fresh.id }
        guard PCStore.save(fresh) else { throw LinkError(code: "storage") }
        do {
            let link = Link.to(fresh.id)
            await link.replacing(old.last)
            // au premier essai, iOS demande l'accès au réseau local : on laisse
            // le temps de répondre
            var found: PC?
            for attempt in 0..<8 where found == nil {
                do { found = try await link.connect(force: true) } catch let e as LinkError where e.code == "unreachable" && attempt < 7 {
                    try await Task.sleep(for: .seconds(1.2))
                }
            }
            guard let pc = found else { throw LinkError.unreachable }
            for o in old { PCStore.remove(o.id) }
            PCStore.last = pc.id
            return pc
        } catch {
            PCStore.remove(fresh.id)
            throw error
        }
    }
}
