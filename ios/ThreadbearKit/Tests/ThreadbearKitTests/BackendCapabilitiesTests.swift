import Foundation
import Testing
@testable import ThreadbearKit

/// Backend version and capability detection against the same cases as the
/// runner, website and Android kit (shared/cases/backend-capabilities.json).
@Suite struct BackendCapabilitiesTests {
    struct Cases: Decodable {
        struct Case: Decodable {
            struct Input: Decodable {
                var apiVersion: Int
                var upstreamApiVersion: Int?
                var forkCapabilities: [String]?
            }
            struct Proof: Decodable { var botWorkspaceAvailable: Bool?; var botWorkspaceMovePending: Bool? }
            struct Expect: Decodable {
                var upstreamApiVersion: Int
                var forkCapabilities: [String]
                var legacyForkFloor: Int
            }
            var name: String
            var input: Input
            var proof: Proof?
            var expect: Expect
        }
        var cases: [Case]
    }

    static func cases() throws -> Cases {
        let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let url = repo.appendingPathComponent("shared/cases/backend-capabilities.json")
        return try JSONDecoder().decode(Cases.self, from: Data(contentsOf: url))
    }

    @Test func theSharedCases() throws {
        let file = try Self.cases()
        #expect(file.cases.count >= 15)
        for c in file.cases {
            let identity = PhoneIdentity(name: "phone", expiresAt: nil, apiVersion: c.input.apiVersion,
                                         upstreamApiVersion: c.input.upstreamApiVersion,
                                         forkCapabilities: c.input.forkCapabilities)
            let resolved = identity.resolvedForkCapabilities(botWorkspaceProven: c.proof?.botWorkspaceAvailable == true,
                                                             provenCapabilities: c.proof?.botWorkspaceMovePending == true ? [ForkBackendCapability.botWorkspaceOwnership] : [])
            #expect(identity.effectiveUpstreamApiVersion == c.expect.upstreamApiVersion, "\(c.name): upstream")
            let known = BackendCompatibility.forkCapabilities.filter { resolved.contains($0) }.sorted()
            #expect(known == c.expect.forkCapabilities.sorted(), "\(c.name): capabilities")
            #expect(!identity.hasForkCapability("bot.futureThing"), "\(c.name): unknown capability")
            #expect(BackendCompatibility.legacyForkFloor(c.input.apiVersion) == c.expect.legacyForkFloor, "\(c.name): legacy fork floor")
        }
    }
}
