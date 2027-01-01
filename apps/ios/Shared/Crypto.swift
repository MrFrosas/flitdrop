// XChaCha20-Poly1305, mêmes octets que packages/core/src/crypto.ts.
// scellé = nonce (24 octets) || chiffré || sceau (16 octets)
import CryptoKit
import Foundation

enum WD {
    static let tag = "wd1"
    static let overhead = 40
    static func aad(_ device: String, _ purpose: String, _ extra: String = "") -> Data {
        Data("\(tag)|\(device)|\(purpose)\(extra.isEmpty ? "" : "|" + extra)".utf8)
    }
}

enum CryptoError: Error { case short, pairing }

enum XChaCha {
    /// HChaCha20 : clé propre à ce message, tirée des 16 premiers octets du nonce.
    static func subkey(_ key: Data, _ nonce: Data) -> SymmetricKey {
        func words(_ d: Data) -> [UInt32] {
            let b = [UInt8](d)
            return stride(from: 0, to: b.count, by: 4).map {
                UInt32(b[$0]) | UInt32(b[$0 + 1]) << 8 | UInt32(b[$0 + 2]) << 16 | UInt32(b[$0 + 3]) << 24
            }
        }
        var x: [UInt32] = [0x6170_7865, 0x3320_646e, 0x7962_2d32, 0x6b20_6574] + words(key) + words(nonce.prefix(16))
        func rotl(_ v: UInt32, _ n: UInt32) -> UInt32 { v << n | v >> (32 - n) }
        func quarter(_ a: Int, _ b: Int, _ c: Int, _ d: Int) {
            x[a] &+= x[b]; x[d] = rotl(x[d] ^ x[a], 16)
            x[c] &+= x[d]; x[b] = rotl(x[b] ^ x[c], 12)
            x[a] &+= x[b]; x[d] = rotl(x[d] ^ x[a], 8)
            x[c] &+= x[d]; x[b] = rotl(x[b] ^ x[c], 7)
        }
        for _ in 0..<10 {
            quarter(0, 4, 8, 12); quarter(1, 5, 9, 13); quarter(2, 6, 10, 14); quarter(3, 7, 11, 15)
            quarter(0, 5, 10, 15); quarter(1, 6, 11, 12); quarter(2, 7, 8, 13); quarter(3, 4, 9, 14)
        }
        var out = [UInt8]()
        for w in x[0..<4] + x[12..<16] {
            out += [UInt8(truncatingIfNeeded: w), UInt8(truncatingIfNeeded: w >> 8), UInt8(truncatingIfNeeded: w >> 16), UInt8(truncatingIfNeeded: w >> 24)]
        }
        return SymmetricKey(data: out)
    }

    static func seal(_ key: Data, _ plain: Data, aad: Data, nonce: Data = .random(24)) throws -> Data {
        let box = try ChaChaPoly.seal(plain, using: subkey(key, nonce), nonce: .init(data: Data(count: 4) + nonce.suffix(8)), authenticating: aad)
        var out = Data(capacity: 24 + box.ciphertext.count + 16)
        out.append(nonce)
        out.append(box.ciphertext)
        out.append(box.tag)
        return out
    }

    static func open(_ key: Data, _ sealed: Data, aad: Data) throws -> Data {
        guard sealed.count >= WD.overhead else { throw CryptoError.short }
        let s = sealed.startIndex
        let nonce = Data(sealed[s..<s + 24])
        let box = try ChaChaPoly.SealedBox(
            nonce: .init(data: Data(count: 4) + nonce.suffix(8)),
            ciphertext: sealed[(s + 24)..<(sealed.endIndex - 16)],
            tag: sealed.suffix(16))
        return try ChaChaPoly.open(box, using: subkey(key, nonce), authenticating: aad)
    }
}

extension Data {
    static func random(_ n: Int) -> Data {
        var g = SystemRandomNumberGenerator()
        return Data((0..<n).map { _ in UInt8.random(in: 0...255, using: &g) })
    }

    var b64u: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    init?(b64u s: String) {
        var t = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        t += String(repeating: "=", count: (4 - t.count % 4) % 4)
        self.init(base64Encoded: t)
    }
}

/// Relier avec le code à 6 chiffres : la clé ne passe jamais en clair.
struct CodeHandshake {
    private let secret = Curve25519.KeyAgreement.PrivateKey()
    var pub: String { secret.publicKey.rawRepresentation.b64u }

    func open(code: String, pcPub: String, sealed: String) throws -> Data {
        guard let raw = Data(b64u: pcPub), let box = Data(b64u: sealed) else { throw CryptoError.pairing }
        let shared = try secret.sharedSecretFromKeyAgreement(with: .init(rawRepresentation: raw)).withUnsafeBytes { Data($0) }
        guard shared.contains(where: { $0 != 0 }) else { throw CryptoError.pairing }
        return try XChaCha.open(Self.key(shared, code, pub, pcPub), box, aad: Data("wd1|codepair".utf8))
    }

    static func key(_ shared: Data, _ code: String, _ phonePub: String, _ pcPub: String) -> Data {
        Data(SHA256.hash(data: Data("flitdrop-codepair-v1|\(code)|\(phonePub)|\(pcPub)|".utf8) + shared))
    }
}
