// L'écran unique : mon ordinateur, envoyer, ce qui est arrivé.
import PhotosUI
import QuickLook
import StoreKit
import SwiftUI

struct RootView: View {
    @State private var pcs = PCStore.all()
    @State private var welcome = false
    var body: some View {
        ZStack {
            Sky()
            if pcs.isEmpty { PairView(first: true).transition(.opacity) } else { HomeView(pcs: pcs).transition(.opacity) }
        }
        .foregroundStyle(Color.ink)
        .animation(.easeInOut(duration: 0.35), value: pcs.isEmpty)
        .onReceive(NotificationCenter.default.publisher(for: PCStore.changed).receive(on: RunLoop.main)) { _ in
            let now = PCStore.all()
            if now.map(\.id) != pcs.map(\.id) { Inbox.shared.open() }
            pcs = now
        }
    }
}

struct Picked: Transferable {
    let url: URL
    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .item) { r in
            let d = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
            try FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
            let u = d.appending(path: r.file.lastPathComponent)
            try FileManager.default.copyItem(at: r.file, to: u)
            return Picked(url: u)
        }
    }
}

struct Flight: Identifiable { let id = UUID(); var art: String; var delay: Double }

struct HomeView: View {
    var pcs: [PC]
    @State private var current = PCStore.last ?? ""
    @State private var photos = false
    @State private var files = false
    @State private var picks: [PhotosPickerItem] = []
    @State private var preparing = false
    @State private var flights: [Flight] = []
    @State private var settings = false
    @State private var all = false
    @State private var note: String?
    @State private var sender = Sender.shared
    @State private var inbox = Inbox.shared
    @Environment(\.accessibilityReduceMotion) private var still
    @Environment(\.requestReview) private var askReview

    private var pc: PC { pcs.first { $0.id == current } ?? pcs[0] }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Spacer()
                Button { settings = true } label: {
                    Image(systemName: "gearshape.fill").font(.system(size: 19)).frame(width: 44, height: 44)
                }
                .accessibilityLabel(t("settings"))
            }
            .padding(.horizontal, 12)
            computers
            status.padding(.top, pcs.count > 1 ? 26 : 8).padding(.horizontal, 28).padding(.bottom, 20)
            sendMenu.padding(.horizontal, 24)
            arrivals.padding(.top, 20)
        }
        .frame(maxWidth: 560)
        .overlay(alignment: .bottom) { flying }
        .photosPicker(isPresented: $photos, selection: $picks, maxSelectionCount: 500, matching: .any(of: [.images, .videos]), preferredItemEncoding: .current)
        .fileImporter(isPresented: $files, allowedContentTypes: [.item, .folder], allowsMultipleSelection: true) { r in
            if case .success(let u) = r { send(urls: u) }
        }
        .onChange(of: picks) { _, p in if !p.isEmpty { send(picks: p); picks = [] } }
        .onChange(of: sender.justDone) { _, j in if j != nil { finished() } }
        .sheet(isPresented: $settings) { SettingsView() }
        .sheet(isPresented: $all) { ReceivedView() }
        #if DEBUG
        #if DEBUG
        .task {
            // photos de la fiche App Store
            if UserDefaults.standard.bool(forKey: "essaiRecus") { try? await Task.sleep(for: .seconds(1)); all = true }
            if let f = UserDefaults.standard.string(forKey: "essaiPartager") {
                try? await Task.sleep(for: .seconds(1))
                let w = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first
                let host = UIViewController(), photo = UIImageView(image: UIImage(contentsOfFile: f))
                photo.contentMode = .scaleAspectFill
                photo.frame = w?.bounds ?? .zero
                host.view = photo
                host.modalPresentationStyle = .fullScreen
                w?.rootViewController?.present(host, animated: false)
                let v = UIActivityViewController(activityItems: [URL(fileURLWithPath: f)], applicationActivities: nil)
                v.popoverPresentationController?.sourceView = photo
                v.popoverPresentationController?.sourceRect = CGRect(x: photo.bounds.midX, y: photo.bounds.maxY - 60, width: 1, height: 1)
                try? await Task.sleep(for: .seconds(0.5))
                host.present(v, animated: true)
            }
        }
        #endif
        #if DEBUG
        .task { if let f = UserDefaults.standard.string(forKey: "essaiEnvoyer") { send(urls: f.split(separator: "|").map { URL(fileURLWithPath: String($0)) }) } }
        #endif
        #endif
        .onAppear { if !pcs.contains(where: { $0.id == current }) { current = pcs[0].id } }
        .onChange(of: pcs) { _, p in if !p.contains(where: { $0.id == current }) { current = p.last?.id ?? "" } }
    }

    private var computers: some View {
        TabView(selection: $current) {
            ForEach(pcs) { p in
                VStack(spacing: 18) {
                    Spacer(minLength: 0)
                    Image(p.art).resizable().scaledToFit().frame(maxWidth: 330, maxHeight: 330)
                        .opacity(inbox.presence[p.id] == .away ? 0.55 : 1)
                        .accessibilityHidden(true)
                    Text(p.name).font(.title(30, .largeTitle)).multilineTextAlignment(.center).lineLimit(2).minimumScaleFactor(0.7).padding(.horizontal, 24)
                    Spacer(minLength: 0)
                }
                .tag(p.id)
            }
        }
        .tabViewStyle(.page(indexDisplayMode: .never))
        .onChange(of: current) { _, c in PCStore.last = c }
        .overlay(alignment: .bottom) {
            if pcs.count > 1 {
                HStack(spacing: 7) { ForEach(pcs) { Circle().fill(Color.ink.opacity($0.id == pc.id ? 1 : 0.35)).frame(width: 7, height: 7) } }.offset(y: 14).accessibilityHidden(true)
            }
        }
    }

    private var job: Job? { sender.jobs.first { $0.pc == pc.id } ?? sender.jobs.first }

    @ViewBuilder private var status: some View {
        VStack(spacing: 12) {
            if let j = job {
                let s = sender.states[j.id] ?? .sending
                Bar(value: sender.progress(j))
                HStack(alignment: .firstTextBaseline) {
                    Text(label(j, s)).font(.text(15)).foregroundStyle(Color.quiet).lineLimit(3).contentTransition(.numericText())
                    Spacer()
                    Button(t("cancel")) { sender.cancel(j) }.font(.strong(15))
                }
            } else if let note {
                Text(note).font(.strong(17)).multilineTextAlignment(.center).transition(.opacity)
            } else if preparing {
                Text(t("preparing")).font(.text(16)).foregroundStyle(Color.quiet)
            } else {
                switch inbox.presence[pc.id] ?? .looking {
                case .ready: Label { Text(t("ready")) } icon: { Circle().fill(Color.good).frame(width: 9, height: 9) }.font(.text(16)).foregroundStyle(Color.quiet)
                case .looking: Text(t("looking")).font(.text(16)).foregroundStyle(Color.quiet)
                case .away: Text(t("away")).font(.text(16)).foregroundStyle(Color.quiet).multilineTextAlignment(.center)
                }
            }
        }
        .frame(minHeight: 50, alignment: .top)
        .animation(.easeInOut(duration: 0.2), value: note)
    }

    private func label(_ j: Job, _ s: SendState) -> String {
        if case .waiting(let c) = s { return why(c) }
        let n = j.files.filter(\.done).count + 1
        var l = j.files.count == 1 ? t("sending.one", j.files[0].name) : j.files.isEmpty ? t("preparing") : t("sending.many", min(n, j.files.count), j.files.count)
        if sender.speed > 200_000 { l += " · \(sizeText(Int(sender.speed)))/s" }
        return l
    }

    private var sendMenu: some View {
        Menu {
            Button { photos = true } label: { Label(t("send.photos"), systemImage: "photo.on.rectangle") }
            Button { files = true } label: { Label(t("send.files"), systemImage: "folder") }
            Button { paste() } label: { Label(t("send.paste"), systemImage: "doc.on.clipboard") }
        } label: {
            Label(t("send"), systemImage: "arrow.up")
                .font(.strong(19)).foregroundStyle(.white).frame(maxWidth: .infinity, minHeight: 60).background(Color.accent, in: .capsule)
        }
        .menuOrder(.fixed)
        .accessibilityIdentifier("send")
    }

    @ViewBuilder private var arrivals: some View {
        VStack(spacing: 0) {
            ForEach(inbox.coming) { c in
                HStack(spacing: 14) {
                    Image(kindArt(c.name, c.mime)).resizable().scaledToFit().frame(width: 44, height: 44)
                    VStack(alignment: .leading, spacing: 8) {
                        Text(c.name).font(.strong(15)).lineLimit(1).truncationMode(.middle)
                        Bar(value: c.size > 0 ? Double(c.got) / Double(c.size) : 1)
                    }
                }
                .padding(.horizontal, 18).padding(.vertical, 11)
            }
            if let r = inbox.items.first {
                ReceivedRow(item: r)
                if inbox.items.count > 1 {
                    Button { all = true } label: {
                        HStack { Text(t("received")); Spacer(); Text("\(inbox.items.count)"); Image(systemName: "chevron.right").font(.system(size: 13, weight: .semibold)) }
                            .font(.strong(15)).padding(.horizontal, 18).frame(minHeight: 48).contentShape(.rect)
                    }
                }
            } else if inbox.coming.isEmpty {
                Text(t("received.empty")).font(.text(15)).foregroundStyle(Color.quiet).multilineTextAlignment(.center).padding(18).frame(maxWidth: .infinity)
            }
        }
        .background(Color.panel, in: .rect(cornerRadius: 24))
        .padding(.horizontal, 16).padding(.bottom, 12)
        .animation(still ? nil : .spring(duration: 0.45), value: inbox.latest)
    }

    private var flying: some View {
        ZStack {
            ForEach(flights) { f in FlyingThing(flight: f) { flights.removeAll { $0.id == f.id } } }
        }
        .allowsHitTesting(false).accessibilityHidden(true)
    }

    private func launch(_ arts: [String]) {
        guard !still else { return }
        flights = arts.prefix(5).enumerated().map { Flight(art: $1, delay: Double($0) * 0.09) }
    }

    private func send(picks: [PhotosPickerItem]) {
        preparing = true
        let id = pc.id
        Task {
            var job = Job(pc: id), lost = 0
            for p in picks {
                if let f = try? await p.loadTransferable(type: Picked.self), (try? Intake.add(f.url, to: &job, move: true)) != nil { continue }
                lost += 1
            }
            go(job, lost)
        }
    }

    private func send(urls: [URL]) {
        preparing = true
        let id = pc.id
        Task {
            let (job, lost) = await Task.detached { () -> (Job, Int) in
                var job = Job(pc: id), lost = 0
                for u in urls {
                    let open = u.startAccessingSecurityScopedResource()
                    defer { if open { u.stopAccessingSecurityScopedResource() } }
                    do { try Intake.add(u, to: &job, move: false) } catch { lost += 1 }
                }
                return (job, lost)
            }.value
            go(job, lost)
        }
    }

    private func paste() {
        let b = UIPasteboard.general
        var job = Job(pc: pc.id)
        if let s = b.url?.absoluteString ?? b.string, !s.isEmpty { job.texts = [s] }
        else if let d = b.data(forPasteboardType: "public.png") ?? b.image?.pngData() {
            let u = FileManager.default.temporaryDirectory.appending(path: "Image \(Date().formatted(.iso8601.year().month().day())).png")
            try? d.write(to: u)
            try? Intake.add(u, to: &job, move: true)
        }
        go(job, 0)
    }

    private func go(_ job: Job, _ lost: Int) {
        preparing = false
        guard !job.files.isEmpty || !job.texts.isEmpty else { return say(lost > 0 ? t("e.unreadable") : t("nothing")) }
        UIImpactFeedbackGenerator(style: .soft).impactOccurred()
        launch(job.texts.map { $0.hasPrefix("http") ? "f-link" : "f-text" } + job.files.map { kindArt($0.name, $0.mime) })
        sender.start(job)
    }

    private func finished() {
        guard let j = sender.justDone else { return }
        let bad = j.files.filter { $0.error != nil }
        let ok = j.files.count - bad.count
        say(bad.isEmpty ? (ok > 1 ? t("sent.many", ok) : t("sent.one")) : j.files.count == 1 ? why(bad[0].error!) : t("sent.some", ok, bad.count))
        if Group.defaults.object(forKey: "haptics") as? Bool ?? true { UINotificationFeedbackGenerator().notificationOccurred(bad.isEmpty ? .success : .warning) }
        if UIApplication.shared.applicationState == .active {
            sender.clearDone()
            if bad.isEmpty { sentWell() }
        }
    }

    /// Un envoi réussi sous les yeux de la personne : avis demandé au 3e, puis
    /// une seule autre fois. C'est iOS qui décide de montrer la demande ou non.
    private func sentWell() {
        let n = Group.defaults.integer(forKey: "sentWell") + 1
        guard n <= 30 else { return }
        Group.defaults.set(n, forKey: "sentWell")
        guard n == 3 || n == 30 else { return }
        Task { try? await Task.sleep(for: .seconds(1.5)); askReview() }
    }

    private func say(_ s: String) {
        note = s
        Task { try? await Task.sleep(for: .seconds(2.6)); if note == s { note = nil } }
    }
}

/// Ce qu'on envoie part du bouton et entre dans l'ordinateur.
struct FlyingThing: View {
    var flight: Flight
    var end: () -> Void
    @State private var go = false
    var body: some View {
        Image(flight.art).resizable().scaledToFit().frame(width: 76, height: 76)
            .scaleEffect(go ? 0.25 : 1)
            .offset(y: go ? -430 : -150)
            .opacity(go ? 0 : 1)
            .onAppear {
                withAnimation(.timingCurve(0.5, -0.15, 0.3, 1, duration: 0.75).delay(flight.delay)) { go = true }
                Task { try? await Task.sleep(for: .seconds(0.9 + flight.delay)); end() }
            }
    }
}

struct ReceivedRow: View {
    var item: Received
    @State private var copied = false
    @State private var preview: URL?
    private var isLink: URL? { item.text.flatMap { s in s.hasPrefix("http") && !s.contains(where: \.isWhitespace) ? URL(string: s) : nil } }

    var body: some View {
        HStack(spacing: 14) {
            Button(action: tap) {
                HStack(spacing: 14) {
                    Group_ {
                        if let d = try? Data(contentsOf: item.thumb), let i = UIImage(data: d) {
                            Image(uiImage: i).resizable().scaledToFill().frame(width: 44, height: 44).clipShape(.rect(cornerRadius: 9)).overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(Color.hair))
                        } else {
                            Image(item.text == nil ? kindArt(item.name, item.mime) : isLink != nil ? "f-link" : "f-text").resizable().scaledToFit().frame(width: 44, height: 44)
                        }
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        Text(item.name).font(.strong(15)).lineLimit(item.text == nil ? 1 : 2).truncationMode(item.text == nil ? .middle : .tail)
                        Text(copied ? t("copied") : detail).font(.text(13, .footnote)).foregroundStyle(Color.quiet).lineLimit(1)
                    }
                    .multilineTextAlignment(.leading)
                    Spacer(minLength: 0)
                }
                .contentShape(.rect)
            }
            if item.text != nil {
                Button { UIPasteboard.general.string = item.text; copied = true } label: { Image(systemName: copied ? "checkmark" : "doc.on.doc").frame(width: 44, height: 44) }
                    .accessibilityLabel(t("copy"))
            } else if let u = item.url {
                ShareLink(item: u) { Image(systemName: "square.and.arrow.up").frame(width: 44, height: 44) }.accessibilityLabel(t("share"))
            }
        }
        .padding(.leading, 18).padding(.trailing, 8).padding(.vertical, 10)
        .quickLookPreview($preview)
    }

    private var detail: String {
        let when = item.date.formatted(.relative(presentation: .named))
        return item.text != nil ? (item.seenVideo == true ? "YouTube · \(when)" : when) : "\(t(item.photos ? "inphotos" : "infiles")) · \(when)"
    }

    private func tap() {
        if let u = isLink { UIApplication.shared.open(u) }
        else if item.text != nil { UIPasteboard.general.string = item.text; copied = true }
        else if let u = item.url { preview = u }
        else if item.photos, let u = URL(string: "photos-redirect://") { UIApplication.shared.open(u) }
    }
}

/// Group est déjà le nom du dossier commun.
struct Group_<C: View>: View { @ViewBuilder var content: C; var body: some View { content } }

struct ReceivedView: View {
    @State private var inbox = Inbox.shared
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        NavigationStack {
            List(inbox.items) { r in
                ReceivedRow(item: r).listRowInsets(.init()).listRowBackground(Color.panel).listRowSeparatorTint(Color.hair)
                    .swipeActions { Button(t("delete"), role: .destructive) { inbox.remove(r) } }
            }
            .scrollContentBackground(.hidden).background(Sky())
            .navigationTitle(t("received")).navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button(t("done")) { dismiss() } } }
        }
        .foregroundStyle(Color.ink).tint(Color.link)
    }
}

struct SettingsView: View {
    @State private var pcs = PCStore.all()
    @State private var removing: PC?
    @State private var adding = false
    @AppStorage("toPhotos", store: Group.defaults) private var toPhotos = true
    @AppStorage("haptics", store: Group.defaults) private var haptics = true
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section(t("computers")) {
                    ForEach(pcs) { p in
                        HStack(spacing: 14) {
                            Image(p.art).resizable().scaledToFit().frame(width: 40, height: 40)
                            Text(p.name).font(.strong(16))
                            Spacer()
                            Button(t("remove")) { removing = p }.font(.text(15)).foregroundStyle(Color.quiet).buttonStyle(.borderless)
                        }
                    }
                    Button { adding = true } label: { Label(t("add"), systemImage: "plus").font(.strong(16)) }
                }
                .listRowBackground(Color.panel)
                Section {
                    Toggle(t("set.photos"), isOn: $toPhotos)
                    Toggle(t("set.haptics"), isOn: $haptics)
                } footer: { Text(t("set.tip")).font(.text(14, .footnote)).foregroundStyle(Color.quiet).padding(.top, 8) }
                .listRowBackground(Color.panel).tint(Color.accent).font(.text(16))
            }
            .scrollContentBackground(.hidden).background(Sky())
            .navigationTitle(t("settings")).navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button(t("done")) { dismiss() } } }
            .confirmationDialog(t("remove.ask", removing?.name ?? ""), isPresented: .init(get: { removing != nil }, set: { if !$0 { removing = nil } }), titleVisibility: .visible) {
                Button(t("remove"), role: .destructive) {
                    if let p = removing { PCStore.remove(p.id); Suggest.forget(p.id); pcs = PCStore.all(); if pcs.isEmpty { dismiss() } }
                }
            }
            .sheet(isPresented: $adding, onDismiss: { pcs = PCStore.all() }) { ZStack { Sky(); PairView(first: false) }.foregroundStyle(Color.ink) }
        }
        .foregroundStyle(Color.ink).tint(Color.link)
    }
}
