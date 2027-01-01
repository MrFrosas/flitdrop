// Envoi : morceaux de 4 Mio chiffrés, plusieurs à la fois, reprise exacte
// après une coupure (l'ordinateur dit ce qu'il a déjà).
import Foundation
import Network
import Observation
import UniformTypeIdentifiers

/// Octets en route, pour une barre qui avance aussi sur un réseau lent.
final class Meter: @unchecked Sendable {
    private let lock = NSLock()
    private var flying: [String: Int] = [:]
    func set(_ k: String, _ n: Int?) { lock.withLock { flying[k] = n } }
    var bytes: Int { lock.withLock { flying.values.reduce(0, +) } }
}

private final class ChunkWatch: NSObject, URLSessionTaskDelegate {
    let meter: Meter, key: String, size: Int
    init(_ m: Meter, _ k: String, _ s: Int) { meter = m; key = k; size = s }
    func urlSession(_ s: URLSession, task: URLSessionTask, didSendBodyData n: Int64, totalBytesSent t: Int64, totalBytesExpectedToSend: Int64) {
        meter.set(key, min(size, Int(t)))
    }
}

actor Slots {
    private var free: Int
    private var queue: [CheckedContinuation<Void, Never>] = []
    init(_ n: Int) { free = n }
    func take() async {
        if free > 0 { free -= 1; return }
        await withCheckedContinuation { queue.append($0) }
    }
    func give() {
        if queue.isEmpty { free += 1 } else { queue.removeFirst().resume() }
    }
}

/// Attend un moment, ou le retour du réseau s'il vient plus tôt.
enum Patience {
    static func wait(_ seconds: Double) async throws {
        let m = NWPathMonitor()
        defer { m.cancel() }
        let changes = AsyncStream<Void> { c in
            let start = Date()
            // le premier appel donne l'état actuel : il ne compte pas
            m.pathUpdateHandler = { p in
                if Date().timeIntervalSince(start) > 0.3, p.status == .satisfied { c.yield() }
            }
            m.start(queue: .global())
        }
        try await withThrowingTaskGroup(of: Void.self) { g in
            g.addTask { try await Task.sleep(for: .seconds(seconds)) }
            g.addTask { for await _ in changes { return }; try await Task.sleep(for: .seconds(seconds)) }
            try await g.next()
            g.cancelAll()
        }
    }
}

enum SendState: Equatable {
    case sending
    /// rien n'est perdu : repart tout seul (ou à la prochaine ouverture)
    case waiting(String)
    case done
}

actor JobRunner {
    private(set) var job: Job
    nonisolated let meter = Meter()
    private let slots: Slots
    private let width: Int
    private let report: @Sendable (Job, SendState) -> Void
    private var saved = Date.distantPast
    private var stopped = false

    /// Ce qui ne s'arrange pas en réessayant tout de suite.
    static let holds: Set<String> = ["dailyLimit", "deviceLimit", "diskFull", "diskDenied", "diskWrite", "deviceUnknown", "authRefused", "wrongPc", "pairingExpired"]
    /// Ce qui ne concerne qu'un fichier.
    static let fileErrors: Set<String> = ["tooBig", "badSize", "badSplit", "refused", "fileChanged", "textEmpty"]

    init(_ job: Job, width: Int, report: @escaping @Sendable (Job, SendState) -> Void) {
        self.job = job
        self.width = width
        slots = Slots(width)
        self.report = report
    }

    private func save(_ force: Bool = false) {
        guard force || Date().timeIntervalSince(saved) > 0.7 else { return }
        saved = Date()
        job.beat = saved
        JobStore.save(job)
    }

    func stop() { stopped = true }

    func run() async -> SendState {
        var delay = 0.5
        job.owner = Bundle.main.bundleIdentifier ?? ""
        save(true)
        while !job.finished, !Task.isCancelled, !stopped {
            let before = job.sent
            do {
                report(job, .sending)
                try await pass()
            } catch is CancellationError {
                break
            } catch {
                let code = (error as? LinkError)?.code ?? "internal"
                save(true)
                report(job, .waiting(code))
                if Self.holds.contains(code) { return .waiting(code) }
                await Link.to(job.pc).lost()
                if job.sent > before { delay = 0.5 }
                do { try await Patience.wait(delay) } catch { break }
                delay = min(delay * 2, 6)
            }
        }
        guard job.finished else {
            save(true)
            return .waiting("paused")
        }
        JobStore.remove(job)
        report(job, .done)
        return .done
    }

    private struct Reply: Decodable { var transferId: String?; var have: [Int]?; var name: String?; var ok: Bool? }

    private func pass() async throws {
        let link = Link.to(job.pc)
        while let t = job.texts.first {
            let _: Reply = try await link.call("text", "/api/phone/text", ["text": t, "mode": "clip"])
            job.texts.removeFirst()
            save(true)
        }
        let todo = job.files.indices.filter { !job.files[$0].done && job.files[$0].error == nil }
        // petits fichiers à plusieurs, gros fichiers deux par deux
        let lanes = todo.contains { job.files[$0].size > 64 << 20 } ? 2 : 3
        try await withThrowingTaskGroup(of: Void.self) { g in
            var it = todo.makeIterator()
            for _ in 0..<lanes { if let i = it.next() { g.addTask { try await self.send(i) } } }
            while try await g.next() != nil {
                if let i = it.next() { g.addTask { try await self.send(i) } }
            }
        }
    }

    /// Début (ou reprise) d'un fichier : numéro de transfert et morceaux déjà là.
    private func open(_ i: Int, _ pc: PC) async throws {
        let f = job.files[i]
        if !pc.features.contains("resume"), let t = f.transfer, let have = try await status(t, pc) {
            job.files[i].have = have
            return
        }
        var meta: [String: Any] = ["name": f.name, "size": f.size, "mime": f.mime, "chunks": f.chunks, "chunkSize": Job.chunk, "lastModified": f.modified]
        if pc.features.contains("resume") { meta["resume"] = f.resume }
        let r: Reply = try await Link.to(job.pc).call("init", "/api/phone/transfer/init", ["meta": meta], timeout: 75)
        guard let t = r.transferId else { throw LinkError(code: "internal") }
        job.files[i].transfer = t
        job.files[i].have = Set(r.have ?? [])
        save(true)
    }

    /// Ordinateur resté sur une version d'avant : on lui demande où il en est.
    private func status(_ t: String, _ pc: PC) async throws -> Set<Int>? {
        let (_, host) = try await Link.to(job.pc).target()
        guard var r = Net.request(host, "/api/phone/transfer/\(t)/status", device: pc.id, timeout: 10) else { return nil }
        r.httpMethod = "GET"
        guard let (d, res) = try? await Net.session.data(for: r) else { throw LinkError.unreachable }
        guard (res as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        struct S: Decodable { var have: [Int] }
        return (try? JSONDecoder().decode(S.self, from: d)).map { Set($0.have) }
    }

    private func send(_ i: Int) async throws {
        do {
            let (pc, host) = try await Link.to(job.pc).target()
            guard let key = Data(b64u: pc.key) else { throw LinkError(code: "authRefused") }
            try await open(i, pc)
            let f = job.files[i], url = job.url(f), tid = f.transfer!
            let missing = (0..<f.chunks).filter { !f.have.contains($0) }
            try await withThrowingTaskGroup(of: Int.self) { g in
                var it = missing.makeIterator()
                let meter = self.meter, slots = self.slots
                func next() {
                    guard let n = it.next() else { return }
                    g.addTask {
                        await slots.take()
                        do {
                            try await Self.push(url, f, tid, n, pc.id, key, host, meter)
                            await slots.give()
                        } catch { await slots.give(); throw error }
                        return n
                    }
                }
                for _ in 0..<width { next() }
                while let n = try await g.next() {
                    job.files[i].have.insert(n)
                    meter.set("\(tid)|\(n)", nil)
                    save()
                    report(job, .sending)
                    next()
                }
            }
            let r: Reply = try await Link.to(job.pc).call("finish", "/api/phone/transfer/\(tid)/finish", ["transferId": tid], timeout: 120)
            if let n = r.name { job.files[i].name = n }
            job.files[i].done = true
            try? FileManager.default.removeItem(at: url)
            save(true)
            report(job, .sending)
        } catch let e as LinkError {
            if Self.fileErrors.contains(e.code) {
                job.files[i].error = e.code
                try? FileManager.default.removeItem(at: job.url(job.files[i]))
                save(true)
                return
            }
            if e.code == "transferNotFound" {
                job.files[i].transfer = nil
                job.files[i].have = []
            }
            throw e
        }
    }

    static func sealed(_ url: URL, _ f: OutFile, _ tid: String, _ n: Int, _ device: String, _ key: Data) throws -> Data {
        let len = min(Job.chunk, f.size - n * Job.chunk)
        guard let h = try? FileHandle(forReadingFrom: url) else { throw LinkError(code: "fileChanged") }
        defer { try? h.close() }
        try h.seek(toOffset: UInt64(n * Job.chunk))
        guard let plain = try h.read(upToCount: len), plain.count == len else { throw LinkError(code: "fileChanged") }
        return try XChaCha.seal(key, plain, aad: WD.aad(device, "chunk", "\(tid)|\(n)"))
    }

    static func chunkRequest(_ host: String, _ tid: String, _ n: Int, _ device: String) -> URLRequest? {
        var r = Net.request(host, "/api/phone/transfer/\(tid)/chunk/\(n)", device: device, timeout: 90)
        r?.setValue("application/octet-stream", forHTTPHeaderField: "content-type")
        return r
    }

    private static func push(_ url: URL, _ f: OutFile, _ tid: String, _ n: Int, _ device: String, _ key: Data, _ host: String, _ meter: Meter) async throws {
        try Task.checkCancellation()
        let body = try sealed(url, f, tid, n, device, key)
        guard let r = chunkRequest(host, tid, n, device) else { throw LinkError.unreachable }
        let id = "\(tid)|\(n)"
        do {
            let (d, res) = try await Net.session.upload(for: r, from: body, delegate: ChunkWatch(meter, id, body.count - WD.overhead))
            let status = (res as? HTTPURLResponse)?.statusCode ?? 0
            guard status == 200 else {
                let j = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any]
                throw LinkError(code: j?["code"] as? String ?? "internal", status: status)
            }
        } catch {
            meter.set(id, nil)
            if Task.isCancelled { throw CancellationError() }
            throw error is LinkError ? error : LinkError.unreachable
        }
    }

    /// Prépare la suite pour iOS, qui l'envoie même app fermée : morceaux
    /// scellés posés sur le disque. Deux fichiers ou 1,5 Go à la fois.
    func handOff(to session: URLSession) async {
        guard let (pc, host) = try? await Link.to(job.pc).target(), let key = Data(b64u: pc.key) else { return }
        let free = (try? job.folder.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]).volumeAvailableCapacityForImportantUsage) ?? 0
        var budget = min(1_500_000_000, Int(free) / 3)
        for i in job.files.indices.filter({ !job.files[$0].done && job.files[$0].error == nil }).prefix(4) {
            guard (try? await open(i, pc)) != nil else { return }
            let f = job.files[i], tid = f.transfer!
            for n in 0..<f.chunks where !f.have.contains(n) {
                budget -= Job.chunk
                guard budget > 0, !Task.isCancelled else { return }
                let part = job.folder.appending(path: "part-\(tid)-\(n)")
                guard let body = try? Self.sealed(job.url(f), f, tid, n, pc.id, key),
                      (try? body.write(to: part, options: .completeFileProtectionUntilFirstUserAuthentication)) != nil,
                      let r = Self.chunkRequest(host, tid, n, pc.id) else { return }
                session.uploadTask(with: r, fromFile: part).resume()
            }
        }
    }
}

/// Prépare les fichiers à envoyer : rangés dans le dossier commun, pour que
/// l'envoi survive à la fermeture du menu Partager ou de l'app.
enum Intake {
    static func add(_ url: URL, to job: inout Job, name: String? = nil, move: Bool) throws {
        let v = try url.resourceValues(forKeys: [.contentModificationDateKey, .isDirectoryKey])
        try FileManager.default.createDirectory(at: job.folder, withIntermediateDirectories: true)
        var f = OutFile(name: name ?? url.lastPathComponent, mime: UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream",
                        size: 0, modified: (v.contentModificationDate ?? Date()).timeIntervalSince1970 * 1000, resume: Data.random(18).b64u)
        let dst = job.url(f)
        if v.isDirectory == true {
            // dossier : iOS en fait une archive
            var failure: Error?, coord: NSError?
            NSFileCoordinator().coordinate(readingItemAt: url, options: .forUploading, error: &coord) { zip in
                do { try FileManager.default.copyItem(at: zip, to: dst) } catch { failure = error }
            }
            if let e = failure ?? coord { throw e }
            f.name += ".zip"
            f.mime = "application/zip"
        } else if move {
            do { try FileManager.default.moveItem(at: url, to: dst) } catch { try FileManager.default.copyItem(at: url, to: dst) }
        } else {
            try FileManager.default.copyItem(at: url, to: dst)
        }
        f.size = (try FileManager.default.attributesOfItem(atPath: dst.path)[.size] as? NSNumber)?.intValue ?? 0
        job.files.append(f)
    }
}

/// Ce que l'écran regarde.
@MainActor @Observable final class Sender {
    static let shared = Sender()
    private(set) var jobs: [Job] = []
    private(set) var states: [String: SendState] = [:]
    private(set) var flying: [String: Int] = [:]
    private(set) var speed: Double = 0
    /// dernier envoi réussi, le temps de le montrer
    private(set) var justDone: Job?
    @ObservationIgnored private var runners: [String: (JobRunner, Task<Void, Never>)] = [:]
    @ObservationIgnored private var ticker: Task<Void, Never>?
    var busy: Bool { !runners.isEmpty }

    func start(_ job: Job) {
        guard runners[job.id] == nil else { return }
        JobStore.save(job)
        if let i = jobs.firstIndex(where: { $0.id == job.id }) { jobs[i] = job } else { jobs.append(job) }
        states[job.id] = .sending
        let small = Bundle.main.bundlePath.hasSuffix(".appex")
        let r = JobRunner(job, width: small ? 3 : 4) { j, s in Task { @MainActor in self.update(j, s) } }
        runners[job.id] = (r, Task {
            let end = await r.run()
            let last = await r.job
            self.runners[job.id] = nil
            self.update(last, end)
        })
        tick()
    }

    private func update(_ j: Job, _ s: SendState) {
        // des nouvelles arrivées après la fin ne comptent plus
        if states[j.id] == .done { return }
        states[j.id] = s
        if let i = jobs.firstIndex(where: { $0.id == j.id }) { jobs[i] = j }
        if s == .done {
            justDone = j
            jobs.removeAll { $0.id == j.id }
        }
    }

    func clearDone() { justDone = nil }

    func progress(_ j: Job) -> Double {
        guard j.total > 0 else { return j.finished ? 1 : 0 }
        return min(1, Double(min(j.total, j.sent + (flying[j.id] ?? 0))) / Double(j.total))
    }

    private func tick() {
        guard ticker == nil else { return }
        ticker = Task {
            var last = -1, at = Date()
            while !runners.isEmpty {
                for (id, r) in runners { flying[id] = r.0.meter.bytes }
                let total = jobs.reduce(0) { $0 + $1.sent + (flying[$1.id] ?? 0) }
                let now = Date()
                if last >= 0, total >= last {
                    let v = Double(total - last) / max(0.05, now.timeIntervalSince(at))
                    speed = speed == 0 ? v : speed * 0.8 + v * 0.2
                }
                last = total
                at = now
                try? await Task.sleep(for: .milliseconds(250))
            }
            speed = 0
            ticker = nil
        }
    }

    func cancel(_ j: Job) {
        runners[j.id]?.1.cancel()
        runners[j.id] = nil
        jobs.removeAll { $0.id == j.id }
        JobStore.remove(j)
    }

    /// Reprend ce qui n'est pas fini (app fermée, menu Partager quitté).
    func resumePending() {
        for j in JobStore.pending() where runners[j.id] == nil {
            // le menu Partager s'en occupe encore
            if j.owner != Bundle.main.bundleIdentifier, j.beat > Date().addingTimeInterval(-6) { continue }
            start(j)
        }
    }

    /// Arrête ici et confie la suite à iOS.
    func handOff(to session: URLSession) async {
        let all = runners
        runners = [:]
        for (_, r) in all {
            await r.0.stop()
            r.1.cancel()
        }
        for (_, r) in all {
            _ = await r.1.value
            await r.0.handOff(to: session)
        }
    }
}
