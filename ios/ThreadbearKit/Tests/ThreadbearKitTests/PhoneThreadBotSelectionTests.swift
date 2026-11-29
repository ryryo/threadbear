import Foundation
import Testing
import ThreadbearKit

struct PhoneThreadBotSelectionTests {
    private let now = Date(timeIntervalSince1970: 1_800_000_010)

    @Test func olderMissingAndUnknownCapabilitiesDoNotEnableDetail() throws {
        for field in ["", ",\"threadBotDetail\":null", ",\"threadBotDetail\":2", ",\"threadBotDetail\":\"1\"", ",\"threadBotDetail\":true"] {
            let identity = try decode(PhoneIdentity.self, "{\"name\":\"Phone\",\"apiVersion\":999\(field)}")
            #expect(!identity.supportsThreadBotDetail)
        }
        let supported = try decode(PhoneIdentity.self, #"{"name":"Phone","threadBotDetail":1,"newField":{}}"#)
        #expect(supported.supportsThreadBotDetail)
    }

    @Test func onlyOrdinaryThreadsWithExactLinksAreCandidates() throws {
        let candidate = try thread(link: #", "botLink":{"botId":"desk","conversationId":"conversation-2","future":true}"#)
        let source = try #require(PhoneThreadBotSource(thread: candidate))
        #expect(source.threadId == "thread-2")
        #expect(source.runnerId == "mac")
        #expect(source.botId == "desk")
        #expect(source.conversationId == "conversation-2")

        for link in ["", #", "botLink":false"#, #", "botLink":{}"#,
                     #", "botLink":{"botId":"desk","conversationId":""}"#,
                     #", "botLink":{"botId":"desk","conversationId":"conversation-2","groupId":"group"}"#,
                     #", "botLink":{"botId":"desk","conversationId":"conversation-2","taskId":""}"#,
                     #", "botLink":{"botId":"desk","conversationId":"conversation-2","taskId":true}"#] {
            let row = try thread(link: link)
            #expect(row.title == "Editor")
            #expect(PhoneThreadBotSource(thread: row) == nil)
        }
    }

    @Test func onlyTheExactCurrentRequestAndCurrentThreadLinkCanRender() throws {
        let source = try source()
        let request = UUID()
        let ready = try reply(request, overriding: ["additionalField": "ignored"])
        guard case let .available(detail) = resolve(source, request, ready) else {
            Issue.record("Expected the exact profile from the same request")
            return
        }
        #expect(detail.profile.name == "Editor")
        #expect(detail.profile.role == "Role")
        #expect(detail.profile.instructions == "Instructions")
        #expect(detail.profile.revision == 7)
        #expect(detail.workspaceId == "workspace-1")
        #expect(detail.epoch == 3)
        let moved = try reply(request, overriding: ["workspaceId": "other-workspace"])
        #expect(PhoneThreadBotSelection.resolve(source: source, requestId: request, response: moved,
                                                connected: true, now: now, expectedWorkspaceId: "workspace-1") == .unavailable)
        for (key, value) in ["requestId": UUID().uuidString, "threadId": "thread-1", "runnerId": "laptop",
                             "botId": "other", "conversationId": "conversation-1", "workspaceId": ""] {
            #expect(resolve(source, request, try reply(request, overriding: [key: value])) == .unavailable)
        }
        let impostor = ["id": "desk-other", "name": "Editor", "role": "Role", "instructions": "Instructions", "revision": 7] as [String: Any]
        #expect(resolve(source, request, try reply(request, overriding: ["profile": impostor])) == .unavailable)
    }

    @Test func disconnectAndReconnectRejectCachedAndDelayedResults() throws {
        let source = try source()
        let oldRequest = UUID()
        let currentRequest = UUID()
        let previous = try reply(oldRequest)
        #expect(PhoneThreadBotSelection.resolve(source: source, requestId: oldRequest, response: previous, connected: false, now: now) == .unavailable)
        #expect(resolve(source, currentRequest, nil) == .checking)
        #expect(resolve(source, currentRequest, previous) == .unavailable)
        guard case .available = resolve(source, currentRequest, try reply(currentRequest)) else {
            Issue.record("A response to the new request should be visible")
            return
        }
    }

    @Test func expiresAtTheBoundaryAndNeverFallsBackAfterWithdrawal() throws {
        let source = try source()
        let request = UUID()
        let ready = try reply(request)
        let expires = Date(timeIntervalSince1970: 1_800_000_020)
        guard case .available = PhoneThreadBotSelection.resolve(source: source, requestId: request, response: ready,
                                                                 connected: true, now: expires.addingTimeInterval(-0.001)) else {
            Issue.record("The last unexpired millisecond should be available")
            return
        }
        #expect(PhoneThreadBotSelection.resolve(source: source, requestId: request, response: ready, connected: true, now: expires) == .unavailable)
        #expect(resolve(source, request, try reply(request, overriding: ["checkedAt": 1_800_000_021_000])) == .unavailable)
        let withdrawn = try decode(PhoneThreadBotDetail.self, #"{"status":"unavailable","requestId":"\#(request.uuidString)"}"#)
        #expect(resolve(source, request, withdrawn) == .unavailable)
        let unknown = try reply(request, overriding: ["status": "future-status"])
        #expect(resolve(source, request, unknown) == .unavailable)
    }

    @Test func subscribesReadOnlyAndPropagatesRevokedPairing() async throws {
        let source = try source()
        let request = UUID()
        let transport = DetailTransport(data: try wireReply(request), expected: [
            "token": .string("fixture"), "threadId": .string(source.threadId), "requestId": .string(request.uuidString),
        ])
        let backend = ConvexBackend(transport: transport, token: "fixture")
        var stream = backend.threadBotDetail(threadId: source.threadId, requestId: request).makeAsyncIterator()
        let response = try await stream.next()
        guard case .available = resolve(source, request, response) else {
            Issue.record("Expected the typed subscription result")
            return
        }
        do {
            _ = try await stream.next()
            Issue.record("Expected an authentication error")
        } catch let error as TransportError {
            #expect(error == .unauthorized("Revoked pairing"))
        }
    }

    private func resolve(_ source: PhoneThreadBotSource, _ requestId: UUID, _ response: PhoneThreadBotDetail?) -> PhoneThreadBotSelection {
        .resolve(source: source, requestId: requestId, response: response, connected: true, now: now)
    }

    private func source() throws -> PhoneThreadBotSource {
        try #require(PhoneThreadBotSource(thread: thread(link: #", "botLink":{"botId":"desk","conversationId":"conversation-2"}"#)))
    }

    private func thread(link: String) throws -> PhoneThread {
        try decode(PhoneThread.self, """
            {"threadId":"thread-2","runnerId":"mac","title":"Editor","cwd":"/fixture","accountId":"fixture",
             "provider":"claude","status":"idle","needsYou":false,"unread":false,"preview":"","lastActivityAt":1800000000000\(link)}
            """)
    }

    private func reply(_ request: UUID, overriding: [String: Any] = [:]) throws -> PhoneThreadBotDetail {
        try JSONDecoder().decode(PhoneThreadBotDetail.self, from: wireReply(request, overriding: overriding))
    }

    private func wireReply(_ request: UUID, overriding: [String: Any] = [:]) throws -> Data {
        let record: [String: Any] = [
            "status": "ready", "requestId": request.uuidString, "threadId": "thread-2", "runnerId": "mac",
            "botId": "desk", "conversationId": "conversation-2", "workspaceId": "workspace-1", "epoch": 3,
            "checkedAt": 1_800_000_000_000, "expiresAt": 1_800_000_020_000,
            "profile": ["id": "desk", "name": "Editor", "role": "Role", "instructions": "Instructions", "revision": 7],
        ]
        return try JSONSerialization.data(withJSONObject: record.merging(overriding) { _, new in new })
    }

    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(type, from: Data(json.utf8))
    }
}

private struct DetailTransport: ConvexTransport {
    let data: Data
    let expected: [String: JSONValue]

    func mutation(_ name: String, _ args: [String: JSONValue]) async throws -> Data {
        Issue.record("Unexpected mutation: \(name)")
        throw TransportError.server("Unexpected mutation")
    }

    func query(_ name: String, _ args: [String: JSONValue]) async throws -> Data {
        Issue.record("Unexpected one-shot query: \(name)")
        throw TransportError.server("Unexpected query")
    }

    func connectionStates() -> AsyncStream<Bool> { AsyncStream { $0.finish() } }

    func subscribe(_ name: String, _ args: [String: JSONValue]) -> AsyncThrowingStream<Data, Error> {
        #expect(name == "phone:threadBotDetail")
        #expect(args == expected)
        return AsyncThrowingStream {
            $0.yield(data)
            $0.finish(throwing: TransportError.unauthorized("Revoked pairing"))
        }
    }
}
