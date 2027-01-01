import SwiftUI
import UserNotifications

@main struct FlitdropApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            RootView().tint(Color.link)
        }
        .onChange(of: phase) { _, p in
            switch p {
            case .active: Background.shared.back()
            case .background: Background.shared.leave()
            default: break
            }
        }
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ a: UIApplication, didFinishLaunchingWithOptions o: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        JobStore.clean()
        return true
    }
    func application(_ a: UIApplication, handleEventsForBackgroundURLSession id: String, completionHandler: @escaping () -> Void) {
        Background.shared.woken(id, completionHandler)
    }
}

/// App quittée en plein envoi : iOS envoie la suite, puis nous réveille pour
/// finir. Revenue au premier plan, l'app reprend la main.
@MainActor final class Background: NSObject {
    static let shared = Background()
    static let id = "app.flitdrop.ios.envoi"
    private var token = UIBackgroundTaskIdentifier.invalid
    private var wake: [String: () -> Void] = [:]
    private var sessions: [String: URLSession] = [:]
    private lazy var relay = Relay()

    private func session(_ id: String) -> URLSession {
        if let s = sessions[id] { return s }
        let c = URLSessionConfiguration.background(withIdentifier: id)
        c.sharedContainerIdentifier = Group.id
        c.sessionSendsLaunchEvents = true
        c.isDiscretionary = false
        c.timeoutIntervalForResource = 24 * 3600
        let s = URLSession(configuration: c, delegate: relay, delegateQueue: nil)
        sessions[id] = s
        return s
    }

    func back() {
        session(Self.id).getAllTasks { $0.forEach { $0.cancel() } }
        Sender.shared.resumePending()
        Inbox.shared.open()
    }

    func leave() {
        Inbox.shared.close()
        guard Sender.shared.busy else { return }
        // avis discret à la fin, sans rien demander
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .provisional]) { _, _ in }
        work()
    }

    /// Quelques secondes de plus ici (les petits envois finissent), puis iOS.
    private func work() {
        guard token == .invalid else { return }
        token = UIApplication.shared.beginBackgroundTask { self.end() }
        Task {
            while Sender.shared.busy, UIApplication.shared.applicationState == .background, UIApplication.shared.backgroundTimeRemaining > 18 {
                try? await Task.sleep(for: .milliseconds(300))
            }
            if UIApplication.shared.applicationState == .background {
                if Sender.shared.busy { await Sender.shared.handOff(to: session(Self.id)) } else { announce() }
            }
            end()
        }
    }

    private func announce() {
        guard let j = Sender.shared.justDone, let pc = PCStore.get(j.pc) else { return }
        let c = UNMutableNotificationContent()
        c.title = t("notif.sent", pc.name)
        c.body = j.files.count == 1 ? j.files[0].name : t("items", max(1, j.files.count))
        UNUserNotificationCenter.current().add(.init(identifier: j.id, content: c, trigger: nil))
    }

    private func end() {
        guard token != .invalid else { return }
        UIApplication.shared.endBackgroundTask(token)
        token = .invalid
    }

    func woken(_ id: String, _ done: @escaping () -> Void) {
        wake[id] = done
        _ = session(id)
    }

    /// Tous les morceaux confiés sont passés : conclure, ou confier la suite.
    fileprivate func drained(_ id: String) {
        if UIApplication.shared.applicationState == .background {
            Sender.shared.resumePending()
            work()
        }
        let d = wake.removeValue(forKey: id)
        Task {
            while token != .invalid { try? await Task.sleep(for: .milliseconds(300)) }
            d?()
        }
    }
}

private final class Relay: NSObject, URLSessionTaskDelegate {
    func urlSession(_ s: URLSession, task: URLSessionTask, didCompleteWithError e: Error?) {
        // le morceau scellé ne sert plus (le fichier d'origine, lui, reste)
        guard let p = task.originalRequest?.url?.pathComponents, p.count >= 7 else { return }
        let part = "part-\(p[p.count - 3])-\(p[p.count - 1])"
        for j in JobStore.pending() { try? FileManager.default.removeItem(at: j.folder.appending(path: part)) }
    }
    func urlSessionDidFinishEvents(forBackgroundURLSession s: URLSession) {
        let id = s.configuration.identifier ?? ""
        Task { @MainActor in Background.shared.drained(id) }
    }
}
