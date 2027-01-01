// Vecteurs produits par packages/core/src/crypto.ts : mêmes octets des deux côtés.
@testable import Flitdrop
import XCTest

final class CryptoTests: XCTestCase {
    private let key = Data((0..<32).map { UInt8(truncatingIfNeeded: $0 * 7 + 3) })
    private let vectors: [(Int, String)] = [
        (0, "kj8c1s-4fxq9Ukg6mvv7pjaR6ughSdaXYcbe9jJ6rTvwwzuQ_MeG5g"),
        (1, "DqGXyf0J-q1V0zXcDnGTTfNSho50QovlRJEVPAgKhyzmL34zOJWDeaA"),
        (63, "daXumGqn0EBNczEka3_zPDDrtiZTVdFQo9De-r2aA1h_4Csy2bUWUay4NSAMBq89aQxspSo1aIfq5bht6potpvFz0fLSInP8ZbgBaTFvDkqsXR0UfxcQYXvxbWuVY8dNphGWFMqdEA"),
        (64, "LXHrWdNTvuFTHPqW-yPx8I9ipDjZJYJs12Metd3kV_XzS1dGeXIfo4t3XCWNECJmyHP1UGSX5R6NDu7oFIXZvwdGvvUB7pxKR4dHFqv_Kv-BYQDUirmXFMF0Ub0vHqPgm0lFfZXFo0c"),
        (65, "2IUiQ8aV25Sg0sOp_ydWD59--VHM0rPs3UWSoPLCdOZsUBAeaDwL_dukhVdB4zK7igArnPTiJm0HnR30pXmEqu3AxevUfVfNvha5CArLLu9TRDYKNJr8LFHr0cpy7v2DZwYq8F54vTCP"),
        (1000, "PCyYRyWajurl_19y23MXUyNvGTRc2VCUmowMESF1oUhqn5XHKtRTI49cjt_sIe12Uul8_Dl8wHu3IsO_jrRi-0bNfyjboTnhYbnz7WHmUCSf9OezP46IFK0yhQdRKW2o-kMOQH47o17b3rSL97ifTPKAJ9dmxLmYSC-aC8DEgBsrJO5lGH7AiXCUhzHTw9VTMCxNJZmJ7GQXoUIW2dsDqsquKhZNce1DvuQXfGp7M0F77huNDOUNCtCnsqWxR6ynV_vK0yH-p5ZSxKAva_zynpEq7CGXa9WKoKu7LWFxvQ1n2YZnIgjd21FPch0Jy4yEShmHf0-EFsWvMUqaABaJq_cLJoohk0p1hiBJcNFgUVHircDV4bUy2BFYPC50dZxfvfGhZgyiYUIiuyTLZgGCi3d8pGEUhN-EVlR0uRaiHdQZNuhfuf8xuTM5iB2rDQ5ZIC3q3TIdyoH-N8r-niIWlCVkEQtBdeIyuC6AgcGtRsgxT2WDCE4qKRIt_ehok1WY_e5WpMCf8IpwP47FdNRQ4ct0jENL5iHwfTM3YozGE1oOa41luXM36uOgMbmkHcJ6zsbQAkmuDCsLn6lb8VoFzzewG_9djY5yiOVmmgGKX5OlWbMFFyfEfri3eczflAW01XJXXuyDBRgiknbWsLWZYs1MQp0OCMOp9gXe33fkuZJh133lr6feZsJ9VPfrl3Rn19w_ulnaGllCwCTWFh-7kTH1WLClK3JaOasLwZYiWaoVnhNZP7sMHX3eiMRHyA0koLjNcjwjTik775XnytIbE19E-U_1hSXDvRe4viTJFYgAcngqGGfBLgcV8LhDUE-cgyr1kCthOldatt5SfMrx6AiVHWNYTlnjKUppUeVwigYNUd93swj9B-p51RrhXKD7Qvgk7euAL0O_1Aq_PVxsxfxjCdIpvGzrgclDMhRDtXEB9_Jfy25LuPNY3b7hb4s_e3AmSPRZWX1T75AnvvFMSwWri5O4WN39zYEWSXVPQ4H-w5DX8N2wbTOEpJkNa6Mc4pBuxeC-9x5DD_ydWYkDg7BqIorZ842tSccvjiaI6-xvN-IBpIOHp5pqNqh4Y-2joUF0X8-RH2DIltjRsIRh2ulW4Iz-gKH_HQ26s8MD6XN40VrAkD46NpMMJeqCmrHSf6jtJHYnutuJ6mZup11-wH0D9v_9x1cIkHSqqas2Dl2NQ0KdtXqTPSP_qJ-iAu3oelk13YzO-XuyTG1SVlPCaBjL_55OhJNtp1gzbkEMUZpcbnaFxYh8y46xV4SLVsfnM5MUXwCnAsmL39p8lHpOam0i40yJPRr-26R8495pGQ-xOiVWNA6g7WtoJJ4Jf5vPjOVkTrS--rw7Lb-jKBnslAXcAQDj6xXz8PrUIUr7T10"),
    ]

    func testOpensWhatTheComputerSeals() throws {
        for (n, s) in vectors {
            let got = try XChaCha.open(key, Data(b64u: s)!, aad: Data("wd1|abc|chunk|t|\(n)".utf8))
            XCTAssertEqual(got, Data((0..<n).map { UInt8(truncatingIfNeeded: $0 * 13) }))
        }
    }

    func testSealsTheSameBytes() throws {
        for (n, s) in vectors {
            let want = Data(b64u: s)!
            let plain = Data((0..<n).map { UInt8(truncatingIfNeeded: $0 * 13) })
            XCTAssertEqual(try XChaCha.seal(key, plain, aad: Data("wd1|abc|chunk|t|\(n)".utf8), nonce: want.prefix(24)), want)
        }
    }

    func testRefusesAnyChange() throws {
        var d = Data(b64u: vectors[4].1)!
        d[40] ^= 1
        XCTAssertThrowsError(try XChaCha.open(key, d, aad: Data("wd1|abc|chunk|t|65".utf8)))
        XCTAssertThrowsError(try XChaCha.open(key, Data(b64u: vectors[4].1)!, aad: Data("wd1|abc|chunk|t|66".utf8)))
    }

    func testLocalAddressesOnly() {
        for h in ["192.168.1.20:47777", "10.0.0.3:47777", "172.20.1.1:80", "100.80.1.1:47777", "127.0.0.1:1", "Mac-mini.local:47777"] { XCTAssertTrue(Net.isLocal(h), h) }
        for h in ["8.8.8.8:80", "flitdrop.com:80", "172.32.0.1:80", "192.168.1.20", "1.2.3:80", "evil.local.com:80", "192.168.1.300:80"] { XCTAssertFalse(Net.isLocal(h), h) }
    }

    func testReadsTheQRCode() {
        let k = key.b64u
        XCTAssertEqual(Pairing.parse("http://192.168.1.5:47777/s/#abcdef12.\(k).inst1234")?.hosts, ["192.168.1.5:47777"])
        XCTAssertNil(Pairing.parse("http://evil.com/s/#abcdef12.\(k).inst1234"))
        XCTAssertNil(Pairing.parse("https://flitdrop.com"))
    }

    /// Toutes les phrases existent, et les jetons %@ / %d sont les mêmes partout.
    @MainActor func testFindsYouTubeVideos() {
        for u in ["https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=4", "https://youtu.be/dQw4w9WgXcQ?si=x", "https://m.youtube.com/shorts/dQw4w9WgXcQ"] { XCTAssertEqual(Inbox.youtube(u), "dQw4w9WgXcQ") }
        for u in ["https://youtube.com.pirate.fr/watch?v=dQw4w9WgXcQ", "https://youtu.be/../../x", "https://www.youtube.com/watch?v=dQw4w9WgXc/", "voir https://youtu.be/dQw4w9WgXcQ", "https://flitdrop.com"] { XCTAssertNil(Inbox.youtube(u)) }
    }
    func testWords() {
        for (k, v) in Words.all {
            XCTAssertEqual(v.count, 3, k)
            let marks = v.map { s in ["%@", "%d"].map { s.components(separatedBy: $0).count } }
            XCTAssertEqual(Set(marks).count, 1, k)
            XCTAssertFalse(v.joined().contains { "\u{2013}\u{2014}".contains($0) }, k)
        }
    }
}
