// Le menu Partager : on touche l'ordinateur, c'est parti.
import Intents
import SwiftUI
import UniformTypeIdentifiers

@objc(ShareViewController) final class ShareViewController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        // la couleur de la pièce tout de suite, pas un écran blanc
        view.backgroundColor = UIColor(Color.day(0xDCE9FF, night: 0x10204F))
        let items = (extensionContext?.inputItems as? [NSExtensionItem] ?? []).flatMap { $0.attachments ?? [] }
        // ordinateur touché directement dans la rangée du haut d'iOS
        let direct = (extensionContext?.intent as? INSendMessageIntent)?.conversationIdentifier
        let host = UIHostingController(rootView: ShareView(items: items, direct: direct) { [weak self] in
            self?.extensionContext?.completeRequest(returningItems: nil)
        })
        addChild(host)
        host.view.frame = view.bounds
        host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        host.view.backgroundColor = .clear
        view.addSubview(host.view)
        host.didMove(toParent: self)
    }
}

/// Sort les éléments partagés de l'app d'origine, sans les charger en mémoire.
enum Loader {
    static func load(_ items: [NSItemProvider], into job: inout Job) async -> Int {
        var lost = 0
        for p in items {
            if let u = await link(p) {
                job.texts.append(u)
            } else if let type = p.registeredTypeIdentifiers.first(where: { UTType($0).map { $0.conforms(to: .data) || $0.conforms(to: .directory) } ?? false && !plain($0) }) {
                let box = Box(job)
                let ok = await withCheckedContinuation { c in
                    _ = p.loadFileRepresentation(forTypeIdentifier: type) { url, _ in
                        guard let url else { return c.resume(returning: false) }
                        var name = p.suggestedName ?? url.lastPathComponent
                        if (name as NSString).pathExtension.isEmpty, !url.pathExtension.isEmpty { name += "." + url.pathExtension }
                        c.resume(returning: (try? Intake.add(url, to: &box.job, name: name, move: false)) != nil)
                    }
                }
                job = box.job
                if !ok { lost += 1 }
            } else if let s = try? await p.loadItem(forTypeIdentifier: UTType.plainText.identifier) {
                if let s = s as? String { job.texts.append(s) } else if let d = s as? Data, let s = String(data: d, encoding: .utf8) { job.texts.append(s) } else { lost += 1 }
            } else { lost += 1 }
        }
        return lost
    }
    private final class Box: @unchecked Sendable { var job: Job; init(_ j: Job) { job = j } }
    private static func plain(_ id: String) -> Bool { [UTType.plainText, .utf8PlainText, .url].map(\.identifier).contains(id) }
    private static func link(_ p: NSItemProvider) async -> String? {
        guard p.hasItemConformingToTypeIdentifier(UTType.url.identifier), !p.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) else { return nil }
        return (try? await p.loadItem(forTypeIdentifier: UTType.url.identifier) as? URL)?.absoluteString
    }
}

struct ShareView: View {
    var items: [NSItemProvider]
    var direct: String?
    var close: () -> Void
    @State private var pcs = PCStore.all()
    @State private var target: PC?
    @State private var job: Job?
    @State private var lost = 0
    @State private var leaving = false
    @State private var sender = Sender.shared

    private var finished: Job? { sender.justDone }

    var body: some View {
        ZStack {
            Sky()
            VStack(spacing: 0) {
                HStack {
                    Spacer()
                    if finished == nil, !pcs.isEmpty { Button(t("cancel"), action: cancel).buttonStyle(QuietButton()) }
                }
                .frame(height: 52).padding(.trailing, 8)
                Spacer(minLength: 0)
                card
                Spacer(minLength: 0)
            }
            .frame(maxWidth: 560)
        }
        .foregroundStyle(Color.ink)
        .onAppear {
            // un seul ordinateur, ou touché dans la rangée du haut : rien à choisir
            if let p = pcs.first(where: { $0.id == direct }) ?? (pcs.count == 1 ? pcs[0] : nil) { send(p) }
        }
        .onChange(of: sender.justDone) { _, j in
            guard let j else { return }
            let bad = j.files.contains { $0.error != nil }
            UINotificationFeedbackGenerator().notificationOccurred(bad ? .warning : .success)
            if !bad, lost == 0 { Task { try? await Task.sleep(for: .seconds(0.9)); leave() } }
        }
    }

    @ViewBuilder private var card: some View {
        VStack(spacing: 18) {
            if let pc = target {
                Image(pc.art).resizable().scaledToFit().frame(maxWidth: 300, maxHeight: 260).accessibilityHidden(true)
                Text(pc.name).font(.title(30)).multilineTextAlignment(.center)
                progress
            } else if pcs.isEmpty {
                Image("mac").resizable().scaledToFit().frame(maxWidth: 300, maxHeight: 260).accessibilityHidden(true)
                Text(t("share.nopc")).font(.text(17)).multilineTextAlignment(.center)
                Button(t("close"), action: leave).buttonStyle(MainButton())
            } else {
                Text(t("share.to")).font(.title(24)).frame(maxWidth: .infinity, alignment: .leading)
                ScrollView {
                    LazyVGrid(columns: pcs.count == 1 ? [GridItem()] : [GridItem(), GridItem()], spacing: 12) {
                        ForEach(pcs) { p in
                            Button { send(p) } label: {
                                VStack(spacing: 10) {
                                    Image(p.art).resizable().scaledToFit().frame(height: 104)
                                    Text(p.name).font(.name(18)).lineLimit(2).multilineTextAlignment(.center)
                                }
                                .frame(maxWidth: .infinity).padding(.vertical, 20).padding(.horizontal, 10)
                                .background(Color.panel, in: .rect(cornerRadius: 24)).contentShape(.rect(cornerRadius: 24))
                            }
                        }
                    }
                }
                .scrollBounceBehavior(.basedOnSize).frame(maxHeight: pcs.count > 2 ? 420 : 200)
            }
        }
        .padding(.horizontal, 24).padding(.top, 28).padding(.bottom, 16)
    }

    @ViewBuilder private var progress: some View {
        if let j = finished {
            let bad = j.files.filter { $0.error != nil }
            Label(bad.isEmpty ? t("sent.one") : bad.count == 1 ? why(bad[0].error!) : t("sent.some", j.files.count - bad.count, bad.count), systemImage: bad.isEmpty ? "checkmark" : "exclamationmark.triangle")
                .labelStyle(.titleAndIcon).accessibilityElement(children: .combine)
                .font(.strong(18)).frame(minHeight: 74)
            if !bad.isEmpty || lost > 0 { Button(t("close"), action: leave).buttonStyle(MainButton()) }
        } else if let id = job?.id, let j = sender.jobs.first(where: { $0.id == id }) {
            let s = sender.states[id] ?? .sending
            VStack(spacing: 12) {
                Bar(value: sender.progress(j))
                Text(line(j, s)).font(.text(15)).foregroundStyle(Color.quiet).multilineTextAlignment(.center)
            }
            .frame(minHeight: 74)
            Button(leaving ? t("preparing") : t("share.leave")) { Task { await away() } }.buttonStyle(QuietButton()).disabled(leaving)
        } else {
            Text(lost > 0 && lost == items.count ? t("e.unreadable") : t("preparing")).font(.text(16)).foregroundStyle(Color.quiet).frame(minHeight: 74)
            if lost > 0, lost == items.count { Button(t("close"), action: leave).buttonStyle(MainButton()) }
        }
    }

    private func line(_ j: Job, _ s: SendState) -> String {
        if case .waiting(let c) = s { return why(c) }
        let n = min(j.files.count, j.files.filter(\.done).count + 1)
        var l = j.files.count == 1 ? t("sending.one", j.files[0].name) : j.files.isEmpty ? t("preparing") : t("sending.many", n, j.files.count)
        if sender.speed > 200_000 { l += " · \(sizeText(Int(sender.speed)))/s" }
        return l
    }

    private func send(_ pc: PC) {
        guard target == nil else { return }
        UIImpactFeedbackGenerator(style: .soft).impactOccurred()
        withAnimation(.spring(duration: 0.35)) { target = pc }
        PCStore.last = pc.id
        Task {
            var j = Job(pc: pc.id)
            lost = await Loader.load(items, into: &j)
            guard !j.files.isEmpty || !j.texts.isEmpty else { lost = items.count; return }
            job = j
            sender.start(j)
            Suggest.donate(pc)
        }
    }

    /// La suite part sans nous : iOS l'envoie, puis réveille l'app pour finir.
    private func away() async {
        leaving = true
        let c = URLSessionConfiguration.background(withIdentifier: "app.flitdrop.ios.partage.\(UUID().uuidString)")
        c.sharedContainerIdentifier = Group.id
        c.sessionSendsLaunchEvents = true
        let s = URLSession(configuration: c)
        await sender.handOff(to: s)
        s.finishTasksAndInvalidate()
        leave()
    }

    private func leave() {
        close()
    }

    private func cancel() {
        if let j = job { sender.cancel(j) }
        leave()
    }
}
