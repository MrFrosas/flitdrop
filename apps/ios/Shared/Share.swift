// Les ordinateurs reliés apparaissent en haut du menu Partager d'iOS.
import Intents
import UIKit

enum Suggest {
    static func donate(_ pc: PC) {
        let i = INSendMessageIntent(recipients: nil, outgoingMessageType: .outgoingMessageText, content: nil, speakableGroupName: INSpeakableString(spokenPhrase: pc.name), conversationIdentifier: pc.id, serviceName: nil, sender: nil, attachments: nil)
        if let d = face(pc) { i.setImage(INImage(imageData: d), forParameterNamed: \.speakableGroupName) }
        INInteraction(intent: i, response: nil).donate(completion: nil)
    }

    /// Objet de l'ordinateur sur un fond bleu, dans une pastille.
    private static func face(_ pc: PC) -> Data? {
        guard let img = UIImage(named: pc.art) else { return nil }
        let s = CGSize(width: 180, height: 180)
        return UIGraphicsImageRenderer(size: s).pngData { c in
            UIColor(red: 0.08, green: 0.33, blue: 0.85, alpha: 1).setFill()
            c.fill(CGRect(origin: .zero, size: s))
            img.draw(in: CGRect(x: 22, y: 22, width: 136, height: 136))
        }
    }

    static func forget(_ id: String) { INInteraction.delete(with: [id]) { _ in } }
}
