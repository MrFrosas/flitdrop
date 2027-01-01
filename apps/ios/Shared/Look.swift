// Identité Flitdrop sur iPhone, la même que sur ordinateur : une pièce claire
// (bleu nuit quand l'iPhone est en sombre), un objet vu de face,
// une seule chose à faire par écran.
import SwiftUI

extension Font {
    static func title(_ s: CGFloat, _ rel: Font.TextStyle = .title) -> Font { .custom("Bricolage-Bold", size: s, relativeTo: rel) }
    static func name(_ s: CGFloat, _ rel: Font.TextStyle = .headline) -> Font { .custom("Bricolage-SemiBold", size: s, relativeTo: rel) }
    static func text(_ s: CGFloat = 16, _ rel: Font.TextStyle = .body) -> Font { .custom("Onest-Regular", size: s, relativeTo: rel) }
    static func strong(_ s: CGFloat = 16, _ rel: Font.TextStyle = .body) -> Font { .custom("Onest-SemiBold", size: s, relativeTo: rel) }
}

extension Color {
    init(hex: UInt32) { self.init(.sRGB, red: Double(hex >> 16 & 255) / 255, green: Double(hex >> 8 & 255) / 255, blue: Double(hex & 255) / 255) }
    static func day(_ d: UInt32, _ da: Double = 1, night n: UInt32, _ na: Double = 1) -> Color {
        Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? UIColor(Color(hex: n).opacity(na)) : UIColor(Color(hex: d).opacity(da)) })
    }
    static let ink = day(0x0D1B3E, night: 0xEEF3FF)
    static let quiet = day(0x46557F, night: 0xB7C4E8)
    static let accent = day(0x1458F5, night: 0x3A6FF8)
    static let link = day(0x1049CF, night: 0x8FB2FF)
    static let panel = day(0xFFFFFF, 0.84, night: 0xFFFFFF, 0.08)
    static let hair = day(0x0D1B3E, 0.1, night: 0xFFFFFF, 0.14)
    static let good = day(0x18B877, night: 0x3DDC97)
}

struct Sky: View {
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        let night = scheme == .dark
        ZStack {
            LinearGradient(colors: night ? [Color(hex: 0x10204F), Color(hex: 0x0A1022)] : [Color(hex: 0xDCE9FF), Color(hex: 0xF6F9FF)], startPoint: .top, endPoint: .bottom)
            RadialGradient(colors: [Color(hex: night ? 0x1E449F : 0xB9D6FF).opacity(night ? 0.75 : 1), .clear], center: .init(x: 0.5, y: 0.22), startRadius: 0, endRadius: 420)
        }
        .ignoresSafeArea()
    }
}

/// Le bouton principal : un seul par écran.
struct MainButton: ButtonStyle {
    func makeBody(configuration c: Configuration) -> some View {
        c.label
            .font(.strong(18))
            .foregroundStyle(.white)
            .frame(maxWidth: .infinity, minHeight: 58)
            .background(Color.accent, in: .capsule)
            .contentShape(.capsule)
            .scaleEffect(c.isPressed ? 0.97 : 1)
            .animation(.spring(duration: 0.25), value: c.isPressed)
    }
}

struct QuietButton: ButtonStyle {
    func makeBody(configuration c: Configuration) -> some View {
        c.label.font(.strong(16)).foregroundStyle(Color.link).frame(minHeight: 44).padding(.horizontal, 12).contentShape(.rect).opacity(c.isPressed ? 0.6 : 1)
    }
}

struct Bar: View {
    var value: Double
    var body: some View {
        GeometryReader { g in
            Capsule().fill(Color.hair)
                .overlay(alignment: .leading) { Capsule().fill(Color.accent).frame(width: max(6, g.size.width * value)) }
                .animation(.linear(duration: 0.25), value: value)
        }
        .frame(height: 6)
        .accessibilityElement()
        .accessibilityValue(Text(value, format: .percent.precision(.fractionLength(0))))
    }
}

func kindArt(_ name: String, _ mime: String = "") -> String {
    let e = (name as NSString).pathExtension.lowercased()
    if mime.hasPrefix("image/") || ["jpg", "jpeg", "png", "heic", "gif", "webp", "dng", "raw"].contains(e) { return "f-photo" }
    if mime.hasPrefix("video/") || ["mov", "mp4", "m4v", "mkv", "avi"].contains(e) { return "f-video" }
    if mime.hasPrefix("audio/") || ["mp3", "m4a", "wav", "flac", "aac"].contains(e) { return "f-audio" }
    switch e {
    case "pdf": return "f-pdf"
    case "zip", "rar", "7z", "gz", "tar": return "f-zip"
    case "xls", "xlsx", "csv", "numbers", "ods": return "f-sheet"
    case "doc", "docx", "pages", "odt", "rtf": return "f-doc"
    case "exe", "msi", "dmg", "pkg", "apk", "app": return "f-app"
    case "txt", "md": return "f-text"
    default: return "f-file"
    }
}

func sizeText(_ n: Int) -> String { ByteCountFormatter.string(fromByteCount: Int64(n), countStyle: .file) }

/// Textes : français, anglais, allemand, selon la langue de l'iPhone.
func t(_ k: String, _ args: CVarArg...) -> String {
    let i = ["en": 0, "fr": 1, "de": 2][Bundle.main.preferredLocalizations.first?.prefix(2).lowercased() ?? "en"] ?? 0
    let s = Words.all[k]?[i] ?? k
    return args.isEmpty ? s : String(format: s, arguments: args)
}

func why(_ code: String) -> String {
    Words.all["e." + code] != nil ? t("e." + code) : t("e.internal")
}

enum Words {
    static let all: [String: [String]] = [
        "pair.title": ["Link your computer", "Relie ton ordinateur", "Verbinde deinen Computer"],
        "pair.sub": ["Open Flitdrop on your computer and scan the code it shows.", "Ouvre Flitdrop sur ton ordinateur et scanne le code affiché.", "Öffne Flitdrop auf deinem Computer und scanne den angezeigten Code."],
        "pair.scan": ["Scan the code", "Scanner le code", "Code scannen"],
        "pair.type": ["Type the 6 digits instead", "Taper les 6 chiffres", "Stattdessen 6 Ziffern eingeben"],
        "pair.get": ["Not on your computer yet? flitdrop.com", "Pas encore sur ton ordinateur ? flitdrop.com", "Noch nicht auf deinem Computer? flitdrop.com"],
        "scan.hint": ["Point at the code on your computer", "Vise le code sur ton ordinateur", "Richte die Kamera auf den Code am Computer"],
        "scan.denied": ["The camera is off for Flitdrop. Type the 6 digits instead.", "L'appareil photo est coupé pour Flitdrop. Tape les 6 chiffres à la place.", "Die Kamera ist für Flitdrop aus. Gib stattdessen die 6 Ziffern ein."],
        "code.title": ["The 6 digits", "Les 6 chiffres", "Die 6 Ziffern"],
        "code.sub": ["They are next to the code on your computer.", "Ils sont à côté du code, sur ton ordinateur.", "Sie stehen neben dem Code auf deinem Computer."],
        "code.looking": ["Looking for your computer…", "Je cherche ton ordinateur…", "Dein Computer wird gesucht…"],
        "code.none": ["No computer found. Is Flitdrop open on it, on the same Wi-Fi?", "Aucun ordinateur trouvé. Flitdrop y est ouvert, sur le même Wi-Fi ?", "Kein Computer gefunden. Ist Flitdrop dort im selben WLAN geöffnet?"],
        "linking": ["Linking…", "Liaison…", "Verbindung…"],
        "linked": ["Linked", "C'est relié", "Verbunden"],
        "ready": ["Ready", "Prêt", "Bereit"],
        "looking": ["Looking…", "Je le cherche…", "Suche…"],
        "away": ["Not found. Same Wi-Fi, computer on?", "Introuvable. Même Wi-Fi, ordinateur allumé ?", "Nicht gefunden. Gleiches WLAN, Computer an?"],
        "send": ["Send", "Envoyer", "Senden"],
        "send.photos": ["Photos and videos", "Photos et vidéos", "Fotos und Videos"],
        "send.files": ["Files", "Fichiers", "Dateien"],
        "send.paste": ["What I copied", "Ce que j'ai copié", "Was ich kopiert habe"],
        "preparing": ["Getting ready…", "Préparation…", "Vorbereitung…"],
        "sending.one": ["Sending %@", "Envoi de %@", "%@ wird gesendet"],
        "sending.many": ["%d of %d", "%d sur %d", "%d von %d"],
        "sent.one": ["Sent", "Envoyé", "Gesendet"],
        "sent.many": ["%d sent", "%d envoyés", "%d gesendet"],
        "sent.some": ["%d sent, %d not sent", "%d envoyés, %d non envoyés", "%d gesendet, %d nicht gesendet"],
        "nothing": ["Nothing to send", "Rien à envoyer", "Nichts zu senden"],
        "cancel": ["Cancel", "Annuler", "Abbrechen"],
        "close": ["Close", "Fermer", "Schließen"],
        "done": ["Done", "OK", "Fertig"],
        "received": ["Received", "Reçus", "Empfangen"],
        "received.empty": ["What your computer sends you arrives here.", "Ce que ton ordinateur t'envoie arrive ici.", "Was dein Computer dir sendet, kommt hier an."],
        "copy": ["Copy", "Copier", "Kopieren"],
        "copied": ["Copied", "Copié", "Kopiert"],
        "inphotos": ["In Photos", "Dans Photos", "In Fotos"],
        "infiles": ["In Files", "Dans Fichiers", "In Dateien"],
        "share": ["Share", "Partager", "Teilen"],
        "delete": ["Delete", "Supprimer", "Löschen"],
        "settings": ["Settings", "Réglages", "Einstellungen"],
        "computers": ["Computers", "Ordinateurs", "Computer"],
        "add": ["Add a computer", "Ajouter un ordinateur", "Computer hinzufügen"],
        "remove": ["Remove", "Retirer", "Entfernen"],
        "remove.ask": ["Remove %@?", "Retirer %@ ?", "%@ entfernen?"],
        "set.photos": ["Put photos in Photos", "Ranger les photos dans Photos", "Fotos in Fotos ablegen"],
        "set.haptics": ["Vibrate when it arrives", "Vibrer à l'arrivée", "Bei Ankunft vibrieren"],
        "set.tip": ["Faster still: in any app, touch Share, then Flitdrop.", "Encore plus rapide : dans n'importe quelle app, touche Partager, puis Flitdrop.", "Noch schneller: In jeder App auf Teilen tippen, dann Flitdrop."],
        "share.to": ["Send to", "Envoyer à", "Senden an"],
        "share.nopc": ["Open the Flitdrop app once to link your computer.", "Ouvre une fois l'app Flitdrop pour relier ton ordinateur.", "Öffne einmal die Flitdrop-App, um deinen Computer zu verbinden."],
        "share.leave": ["Continue in the background", "Continuer en arrière-plan", "Im Hintergrund fortsetzen"],
        "notif.sent": ["Sent to %@", "Envoyé à %@", "An %@ gesendet"],
        "items.one": ["1 item", "1 élément", "1 Objekt"],
        "items": ["%d items", "%d éléments", "%d Objekte"],
        "e.unreachable": ["Computer not found. It will resume by itself.", "Ordinateur introuvable. Ça reprendra tout seul.", "Computer nicht gefunden. Es geht von selbst weiter."],
        "e.paused": ["Paused. It will resume by itself.", "En pause. Ça reprendra tout seul.", "Pausiert. Es geht von selbst weiter."],
        "e.dailyLimit": ["Today's free limit is reached on your computer. The rest will leave tomorrow.", "La limite gratuite du jour est atteinte sur ton ordinateur. La suite partira demain.", "Das kostenlose Tageslimit ist auf deinem Computer erreicht. Der Rest folgt morgen."],
        "e.deviceLimit": ["Paused: the free version keeps one device of each kind. Unlock Pro on your computer to use both.", "En pause : la version gratuite garde un appareil de chaque sorte. Passe à Pro sur ton ordinateur pour garder les deux.", "Pausiert: Die kostenlose Version behält ein Gerät jeder Art. Hol dir Pro am Computer, um beide zu nutzen."],
        "e.diskFull": ["Your computer's disk is full.", "Le disque de ton ordinateur est plein.", "Die Festplatte deines Computers ist voll."],
        "e.diskDenied": ["Your computer refuses to write in the Flitdrop folder.", "Ton ordinateur refuse d'écrire dans le dossier Flitdrop.", "Dein Computer erlaubt kein Schreiben im Flitdrop-Ordner."],
        "e.deviceUnknown": ["This iPhone was removed on your computer. Link it again.", "Cet iPhone a été retiré sur ton ordinateur. Relie-le de nouveau.", "Dieses iPhone wurde auf deinem Computer entfernt. Verbinde es erneut."],
        "e.authRefused": ["This link is no longer valid. Link your computer again.", "Ce lien n'est plus valable. Relie ton ordinateur de nouveau.", "Diese Verbindung gilt nicht mehr. Verbinde deinen Computer erneut."],
        "e.wrongPc": ["Another computer answered. Link yours again.", "Un autre ordinateur a répondu. Relie le tien de nouveau.", "Ein anderer Computer hat geantwortet. Verbinde deinen erneut."],
        "e.pairingExpired": ["This code has expired. Scan the new one.", "Ce code a expiré. Scanne le nouveau.", "Dieser Code ist abgelaufen. Scanne den neuen."],
        "e.pairCodeWrong": ["These are not the right digits.", "Ce ne sont pas les bons chiffres.", "Das sind nicht die richtigen Ziffern."],
        "e.tooManyTries": ["Too many tries. Wait a minute.", "Trop d'essais. Attends une minute.", "Zu viele Versuche. Warte eine Minute."],
        "e.badCode": ["This is not a Flitdrop code.", "Ce n'est pas un code Flitdrop.", "Das ist kein Flitdrop-Code."],
        "e.tooBig": ["Too big for the limit set on your computer.", "Trop gros pour la limite réglée sur ton ordinateur.", "Zu groß für das Limit auf deinem Computer."],
        "e.refused": ["Refused on your computer.", "Refusé sur ton ordinateur.", "Auf deinem Computer abgelehnt."],
        "e.badSize": ["Empty file.", "Fichier vide.", "Leere Datei."],
        "e.noSpace": ["Not enough room on this iPhone.", "Pas assez de place sur cet iPhone.", "Nicht genug Platz auf diesem iPhone."],
        "e.unreadable": ["This item could not be read.", "Cet élément n'a pas pu être lu.", "Dieses Objekt konnte nicht gelesen werden."],
        "e.internal": ["Something failed. It will try again.", "Quelque chose a échoué. Nouvel essai bientôt.", "Etwas ist fehlgeschlagen. Neuer Versuch folgt."],
    ]
}
