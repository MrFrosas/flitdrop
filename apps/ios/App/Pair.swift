// Relier un ordinateur : viser le code, ou taper les 6 chiffres.
import AVFoundation
import Network
import SwiftUI

/// Ordinateurs qui affichent leur code en ce moment (Bonjour).
@MainActor @Observable final class Nearby {
    private(set) var hosts: [String] = []
    @ObservationIgnored private var browser: NWBrowser?
    @ObservationIgnored private var resolving: [NWEndpoint: NWConnection] = [:]

    func start() {
        guard browser == nil else { return }
        let b = NWBrowser(for: .bonjour(type: "_flitdrop._tcp", domain: nil), using: .tcp)
        b.browseResultsChangedHandler = { r, _ in Task { @MainActor in r.forEach { self.resolve($0.endpoint) } } }
        b.start(queue: .main)
        browser = b
    }
    func stop() {
        browser?.cancel()
        browser = nil
        resolving.values.forEach { $0.cancel() }
        resolving = [:]
    }
    private func resolve(_ e: NWEndpoint) {
        guard resolving[e] == nil else { return }
        let p = NWParameters.tcp
        (p.defaultProtocolStack.internetProtocol as? NWProtocolIP.Options)?.version = .v4
        let c = NWConnection(to: e, using: p)
        resolving[e] = c
        c.stateUpdateHandler = { s in
            guard case .ready = s, case .hostPort(let h, let port)? = c.currentPath?.remoteEndpoint else { return }
            let ip = "\(h)".split(separator: "%").first.map(String.init) ?? "\(h)"
            c.cancel()
            Task { @MainActor in
                let host = "\(ip):\(port.rawValue)"
                if Net.isLocal(host), !self.hosts.contains(host) { self.hosts.append(host) }
            }
        }
        c.start(queue: .main)
    }
}

struct PairView: View {
    var first: Bool
    @State private var scanning = false
    @State private var typing = false
    @State private var busy = false
    @State private var linked: PC?
    @State private var error: String?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(spacing: 0) {
            if !first {
                HStack { Spacer(); Button(t("close")) { dismiss() }.buttonStyle(QuietButton()) }.padding(.top, 8).padding(.trailing, 8)
            }
            Spacer(minLength: 0)
            ZStack {
                Image(linked?.art ?? "mac").resizable().scaledToFit().frame(maxWidth: 320)
                Image("ios").resizable().scaledToFit().frame(maxWidth: 124).offset(x: 122, y: 62)
            }
            .frame(maxHeight: 340).accessibilityHidden(true)
            Text(linked != nil ? t("linked") : busy ? t("linking") : t("pair.title")).font(.title(34, .largeTitle)).multilineTextAlignment(.center).padding(.top, 36)
            Text(linked?.name ?? error ?? t("pair.sub")).font(.text(17)).foregroundStyle(Color.quiet).multilineTextAlignment(.center).padding(.top, 10).padding(.horizontal, 20)
            Spacer(minLength: 24)
            VStack(spacing: 6) {
                Button(t("pair.scan")) { error = nil; scanning = true }.buttonStyle(MainButton())
                Button(t("pair.type")) { error = nil; typing = true }.buttonStyle(QuietButton())
            }
            .opacity(busy || linked != nil ? 0 : 1)
            if first {
                ShareLink(item: URL(string: "https://flitdrop.com")!) { Text(t("pair.get")).font(.text(14, .footnote)).foregroundStyle(Color.quiet).frame(minHeight: 44) }
                    .opacity(busy || linked != nil ? 0 : 1)
            }
        }
        .padding(.horizontal, 24).padding(.bottom, 12).frame(maxWidth: 560)
        .sheet(isPresented: $scanning) { ScanView { s in scanning = false; found(s) } type: { scanning = false; typing = true } }
        .sheet(isPresented: $typing) { CodeView { pc in typing = false; link(pc) }.presentationDetents([.medium, .large]) }
        #if DEBUG
        // essais automatiques dans le simulateur, qui n'a pas d'appareil photo
        #if DEBUG
        .task { if first, let s = UserDefaults.standard.string(forKey: "essaiRelier") { found(s) } }
        #endif
        #endif
    }

    private func found(_ s: String) {
        guard let pc = Pairing.parse(s) else { error = t("e.badCode"); return }
        link(pc)
    }

    private func link(_ pc: PC) {
        busy = true
        error = nil
        Task {
            do {
                let ok = try await Pairing.finish(pc)
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                Suggest.donate(ok)
                linked = ok
                busy = false
                Inbox.shared.open()
                if !first { try? await Task.sleep(for: .seconds(0.9)); dismiss() }
            } catch {
                busy = false
                let c = (error as? LinkError)?.code ?? "internal"
                self.error = c == "unreachable" ? t("away") : why(c)
            }
        }
    }
}

struct CodeView: View {
    var done: (PC) -> Void
    @State private var code = ""
    @State private var nearby = Nearby()
    @State private var error: String?
    @State private var busy = false
    @FocusState private var focus: Bool

    var body: some View {
        ZStack {
            Sky()
            VStack(spacing: 10) {
                Text(t("code.title")).font(.title(28)).padding(.top, 30)
                Text(t("code.sub")).font(.text(16)).foregroundStyle(Color.quiet).multilineTextAlignment(.center)
                TextField("", text: $code, prompt: Text(verbatim: "000000").foregroundColor(Color.ink.opacity(0.28)))
                    .font(.title(50, .largeTitle)).monospacedDigit().kerning(8).multilineTextAlignment(.center)
                    .keyboardType(.numberPad).textContentType(.oneTimeCode).focused($focus).disabled(busy)
                    .accessibilityIdentifier("code")
                    .padding(.vertical, 12)
                Text(busy ? t("code.looking") : error ?? " ").font(.text(16)).foregroundStyle(Color.quiet).multilineTextAlignment(.center)
                Spacer()
            }
            .padding(.horizontal, 24)
        }
        .foregroundStyle(Color.ink)
        .onAppear { nearby.start(); focus = true }
        .onDisappear { nearby.stop() }
        .onChange(of: code) { _, c in
            let d = String(c.filter(\.isNumber).prefix(6))
            if d != c { code = d } else if d.count == 6 { claim(d) }
        }
    }

    private func claim(_ c: String) {
        busy = true
        error = nil
        Task {
            // le temps de trouver les ordinateurs et de répondre à iOS
            for _ in 0..<40 where nearby.hosts.isEmpty { try? await Task.sleep(for: .milliseconds(250)) }
            var why_ = t("code.none")
            for h in nearby.hosts {
                do { done(try await Pairing.claim(code: c, host: h)); return } catch {
                    let e = (error as? LinkError)?.code ?? "internal"
                    if e != "unreachable" { why_ = why(e) }
                }
            }
            error = why_
            busy = false
            code = ""
            focus = true
        }
    }
}

struct ScanView: View {
    var found: (String) -> Void
    var type: () -> Void
    @State private var denied = false
    var body: some View {
        ZStack {
            if denied {
                Sky()
                VStack(spacing: 20) {
                    Text(t("scan.denied")).font(.text(18)).multilineTextAlignment(.center)
                    Button(t("pair.type"), action: type).buttonStyle(MainButton())
                }.padding(28)
            } else {
                Camera(found: found).ignoresSafeArea()
                VStack {
                    Spacer()
                    Text(t("scan.hint")).font(.strong(17)).padding(.horizontal, 20).padding(.vertical, 12).background(.black.opacity(0.55), in: .capsule).padding(.bottom, 40)
                }
                RoundedRectangle(cornerRadius: 34).strokeBorder(.white, lineWidth: 4).frame(width: 240, height: 240).accessibilityHidden(true)
            }
        }
        .foregroundStyle(.white).environment(\.colorScheme, .dark)
        .task { denied = await !AVCaptureDevice.requestAccess(for: .video) || AVCaptureDevice.default(for: .video) == nil }
    }
}

private struct Camera: UIViewRepresentable {
    var found: (String) -> Void
    func makeUIView(context: Context) -> Preview { Preview(found) }
    func updateUIView(_ v: Preview, context: Context) {}
    static func dismantleUIView(_ v: Preview, coordinator: ()) { v.stop() }

    final class Preview: UIView, AVCaptureMetadataOutputObjectsDelegate {
        private let session = AVCaptureSession()
        private let queue = DispatchQueue(label: "app.flitdrop.camera")
        private let found: (String) -> Void
        private var over = false
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }

        init(_ f: @escaping (String) -> Void) {
            found = f
            super.init(frame: .zero)
            let l = layer as! AVCaptureVideoPreviewLayer
            l.videoGravity = .resizeAspectFill
            l.session = session
            Task {
                guard await AVCaptureDevice.requestAccess(for: .video) else { return }
                queue.async { self.start() }
            }
        }
        required init?(coder: NSCoder) { nil }

        private func start() {
            guard let d = AVCaptureDevice.default(for: .video), let i = try? AVCaptureDeviceInput(device: d), session.canAddInput(i) else { return }
            session.addInput(i)
            let o = AVCaptureMetadataOutput()
            guard session.canAddOutput(o) else { return }
            session.addOutput(o)
            o.setMetadataObjectsDelegate(self, queue: .main)
            o.metadataObjectTypes = [.qr]
            session.startRunning()
        }
        func stop() { queue.async { self.session.stopRunning() } }
        func metadataOutput(_ o: AVCaptureMetadataOutput, didOutput m: [AVMetadataObject], from c: AVCaptureConnection) {
            guard !over, let s = (m.first as? AVMetadataMachineReadableCodeObject)?.stringValue, Pairing.parse(s) != nil else { return }
            over = true
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            found(s)
        }
    }
}
