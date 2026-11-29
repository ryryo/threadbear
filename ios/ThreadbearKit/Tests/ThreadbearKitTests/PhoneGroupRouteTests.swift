import Foundation
import Testing
@testable import ThreadbearKit

private let selected = PhoneGroupLocator(runnerId: "owner-a", workspaceId: "workspace", epoch: 3, groupId: "a")!
private let other = PhoneGroupLocator(runnerId: "owner-a", workspaceId: "workspace", epoch: 3, groupId: "b")!
private let moved = PhoneGroupLocator(runnerId: "owner-b", workspaceId: "workspace", epoch: 4, groupId: "a")!
private let request = UUID()
private let now = Date(timeIntervalSince1970: 10)

private func json<T: Decodable>(_ text: String, as type: T.Type) throws -> T {
    try JSONDecoder().decode(type, from: Data(text.utf8))
}

private func detailJSON(requestId: UUID = request, locator: PhoneGroupLocator = selected,
                        groupId: String = "a", status: String = "idle", events: String = "[]", expires: Int = 20_000,
                        memory: String? = nil) -> String {
    """
    {"status":"ready","requestId":"\(requestId)","runnerId":"\(locator.runnerId)","workspaceId":"\(locator.workspaceId)",
    "epoch":\(locator.epoch),"groupId":"\(locator.groupId)","checkedAt":9000,"expiresAt":\(expires),
    "group":{"id":"\(groupId)","title":"Same title","status":"\(status)","queued":1,"events":\(events),"threadId":"ignore"}\(memory.map { ",\"memory\":\($0)" } ?? "")}
    """
}

@Test func pairedGroupOnlyAllowsTheCurrentExactReply() throws {
    let reply = try json(detailJSON(), as: PhoneGroupDetail.self)
    #expect(reply.preview(for: selected, requestId: request, now: now)?.title == "Same title")
    let nextRequest = UUID()
    let wrongWorkspace = try #require(PhoneGroupLocator(runnerId: "owner-a", workspaceId: "other", epoch: 3, groupId: "a"))
    let wrongEpoch = try #require(PhoneGroupLocator(runnerId: "owner-a", workspaceId: "workspace", epoch: 4, groupId: "a"))
    let wrongOwner = try #require(PhoneGroupLocator(runnerId: "owner-b", workspaceId: "workspace", epoch: 3, groupId: "a"))
    for locator in [other, moved, wrongWorkspace, wrongEpoch, wrongOwner] {
        #expect(reply.preview(for: locator, requestId: request, now: now) == nil)
    }
    #expect(reply.preview(for: selected, requestId: nextRequest, now: now) == nil)
    #expect(reply.preview(for: selected, requestId: request, now: Date(timeIntervalSince1970: 20)) == nil)
    let fresh = try json(detailJSON(requestId: nextRequest), as: PhoneGroupDetail.self)
    #expect(fresh.preview(for: selected, requestId: nextRequest, now: now)?.id == "a")
    let unavailable = try json("""
        {"status":"unavailable","requestId":"\(request)"}
        """, as: PhoneGroupDetail.self)
    #expect(unavailable.preview(for: selected, requestId: request, now: now) == nil)
    let mismatched = try json(detailJSON(groupId: "b"), as: PhoneGroupDetail.self)
    #expect(mismatched.preview(for: selected, requestId: request, now: now) == nil)
    let duplicate = try json(detailJSON(events: """
        [{"id":"duplicate","text":"first"},{"id":"duplicate","text":"second"}]
        """), as: PhoneGroupDetail.self)
    #expect(duplicate.preview(for: selected, requestId: request, now: now) == nil)
    #expect(throws: DecodingError.self) { try json(detailJSON(status: "unknown"), as: PhoneGroupDetail.self) }
}

@Test func pairedGroupCapabilityIsNotInferredFromAPIVersion() throws {
    let legacy = try json(#"{"name":"Device","apiVersion":999}"#, as: PhoneIdentity.self)
    #expect(legacy.groupDetail == .legacy)
    let paired = try json(#"{"name":"Device","groupDetail":1}"#, as: PhoneIdentity.self)
    #expect(paired.groupDetail == .paired)
    for malformed in ["null", "false", "2", "\"1\"", "{}"] {
        let refused = try json("""
            {"name":"Device","groupDetail":\(malformed)}
            """, as: PhoneIdentity.self)
        #expect(refused.groupDetail == .unavailable)
    }
}

@Test func pairedGroupNotesComeFromTheSameAuthorizedReplyOnly() throws {
    let note = #"{"scope":"group","scopeId":"a","revision":"rev-3","rows":[{"id":"note","text":"Exact Group note","pinned":false}]}"#
    let ready = try json(detailJSON(memory: note), as: PhoneGroupDetail.self)
    let workspace = try #require(ready.notesWorkspace(for: selected, requestId: request, now: now))
    #expect(workspace.ownerRunnerId == selected.runnerId)
    #expect(workspace.workspaceId == selected.workspaceId)
    #expect(workspace.epoch == selected.epoch)
    #expect(workspace.notes.first?.revision == "rev-3")
    #expect(workspace.notes.first?.rows.first?.text == "Exact Group note")
    #expect(workspace.tasks.isEmpty && workspace.profiles.isEmpty && workspace.groups.isEmpty)
    #expect(ready.notesWorkspace(for: other, requestId: request, now: now) == nil)
    #expect(ready.notesWorkspace(for: selected, requestId: UUID(), now: now) == nil)
    for invalid in [nil, "123", note.replacingOccurrences(of: #""scopeId":"a""#, with: #""scopeId":"b""#),
                    note.replacingOccurrences(of: #""scope":"group""#, with: #""scope":"bot""#)] {
        let reply = try json(detailJSON(memory: invalid), as: PhoneGroupDetail.self)
        #expect(reply.notesWorkspace(for: selected, requestId: request, now: now) == nil)
        #expect(reply.preview(for: selected, requestId: request, now: now) != nil)
    }
}

@Test func pairedGroupKeepsExactDraftAndOperationUntilSavedEventReceipt() throws {
    var draft = PhoneGroupPostDraft()
    draft.edit("Same text")
    let begun = draft.begin(for: selected)
    let operation = try #require(begun)
    #expect(draft.begin(for: selected) == operation)
    #expect(draft.begin(for: other) == nil)
    #expect(draft.begin(for: moved) == nil)
    draft.queued("command", for: operation)
    var attemptedEdit = draft
    attemptedEdit.edit("Should not replace a pending payload")
    #expect(attemptedEdit == draft)
    for reply in [
        #"{"state":"pending","result":{"outcome":"saved","eventId":"saved-event"}}"#,
        #"{"state":"failed","result":{"outcome":"saved","eventId":"saved-event"}}"#,
        #"{"state":"done","result":{"outcome":"saved"}}"#,
        #"{"state":"done","result":{"outcome":"saved","eventId":"  "}}"#,
        #"{"state":"done","result":{"outcome":"unknown","eventId":"saved-event"}}"#,
    ] {
        #expect(try !draft.confirm(json(reply, as: PhoneBotEditStatus.self), commandId: "command", for: operation))
        #expect(draft.text == "Same text")
    }
    let saved = try json(#"{"state":"done","result":{"outcome":"saved","eventId":"saved-event"}}"#, as: PhoneBotEditStatus.self)
    let wrongCommand = draft.confirm(saved, commandId: "other-command", for: operation)
    #expect(!wrongCommand)
    #expect(draft.text == "Same text")
    draft.retryMailbox("command", for: operation)
    #expect(draft.begin(for: selected) == operation)
    draft.queued("retried-command", for: operation)
    let staleReceipt = draft.confirm(saved, commandId: "command", for: operation)
    #expect(!staleReceipt)
    let confirmed = draft.confirm(saved, commandId: "retried-command", for: operation)
    #expect(confirmed)
    #expect(draft.text.isEmpty)
    #expect(draft.awaitingEventIds == ["saved-event"])
    let sameText = try json(detailJSON(events: #"[{"id":"not-saved-event","text":"Same text"}]"#), as: PhoneGroupDetail.self)
    draft.observe(try #require(sameText.preview(for: selected, requestId: request, now: now)))
    #expect(draft.awaitingEventIds == ["saved-event"])
    let exactEvent = try json(detailJSON(events: #"[{"id":"saved-event","text":"Same text"}]"#), as: PhoneGroupDetail.self)
    draft.observe(try #require(exactEvent.preview(for: selected, requestId: request, now: now)))
    #expect(draft.awaitingEventIds.isEmpty)
    draft.edit("Next draft")
    let nextSubmission = draft.begin(for: selected)
    let next = try #require(nextSubmission)
    #expect(next.operationId != operation.operationId)
    draft.queued("next-command", for: next)
    let staleOperation = draft.confirm(saved, commandId: "next-command", for: operation)
    #expect(!staleOperation)
    #expect(draft.text == "Next draft")
}

@Test func pairedGroupTransportUsesOnlyLocatorAndExactMailboxPayload() async throws {
    let transport = GroupRouteTransport()
    let backend = ConvexBackend(transport: transport, token: "fixture-token")
    for try await reply in backend.groupDetail(locator: selected, requestId: request) {
        #expect(reply.preview(for: selected, requestId: request, now: now) != nil)
    }
    var draft = PhoneGroupPostDraft()
    draft.edit("Same text")
    let begun = draft.begin(for: selected)
    let operation = try #require(begun)
    await #expect(throws: TransportError.self) { try await backend.postToGroup(operation) }
    let repeated = draft.begin(for: selected)
    let retry = try #require(repeated)
    #expect(try await backend.postToGroup(retry) == "fixture-command")
    let sent = await transport.sent
    let expected: [String: JSONValue] = [
        "token": .string("fixture-token"), "runnerId": .string("owner-a"),
        "input": .object(["workspaceId": .string("workspace"), "epoch": .number(3), "operationId": .string(operation.operationId.uuidString),
                          "action": .object(["kind": .string("group.post"), "groupId": .string("a"), "text": .string("Same text")])]),
    ]
    #expect(sent == [expected, expected])
}

@MainActor @Test(arguments: [
    #"{"state":"failed","delivery":"uncertain"}"#,
    #"{"state":"failed"}"#,
    #"{"state":"failed","delivery":{"future":true}}"#,
    #"{"state":"done"}"#,
    #"{"state":"done","result":{"outcome":"saved","eventId":"  "}}"#,
    #"{"state":"done","result":{"outcome":"saved","eventId":123}}"#,
    #"{"state":"future-terminal"}"#,
    "null",
]) func ambiguousGroupPostReceiptRetriesTheExactOperation(raw: String) async throws {
    let wire = RecoveryTransport(firstReceipt: raw)
    let backend = ConvexBackend(transport: wire, token: "fixture-token")
    var draft = PhoneGroupPostDraft()
    draft.edit(" Exact payload ")
    let begun = draft.begin(for: selected)
    let operation = try #require(begun)
    for result in [PhoneGroupPostDraft.Report.unconfirmed, .saved] {
        let report = try await PhoneGroupPostDraft.follow(operation, backend: backend, current: { draft }, update: { draft = $0 })
        #expect(report == result)
        if result == .unconfirmed {
            #expect(draft.commandId == nil)
            #expect(!draft.canEdit)
            draft.edit("Do not replace")
            #expect(draft.text == operation.text)
            #expect(draft.begin(for: selected) == operation)
            #expect(draft.begin(for: moved) == nil)
        }
    }
    #expect(draft.text.isEmpty)
    #expect(draft.awaitingEventIds == ["exact-saved"])
    let queued = await wire.mutations
    #expect(queued.count == 2)
    #expect(queued.first == queued.last)
    #expect(queued.last?["runnerId"] == .string(selected.runnerId))
    #expect(queued.last?["input"] == .object([
        "workspaceId": .string(selected.workspaceId), "epoch": .number(Double(selected.epoch)), "operationId": .string(operation.operationId.uuidString),
        "action": .object(["kind": .string("group.post"), "groupId": .string(selected.groupId), "text": .string(operation.text)]),
    ]))
}

@MainActor @Test func groupPostAllowsEditingOnlyWhenNoAttemptMightHaveSaved() async throws {
    let refused = #"{"state":"failed","delivery":"not-delivered"}"#
    for first in [refused, #"{"state":"failed","delivery":"uncertain"}"#] {
        let wire = RecoveryTransport(firstReceipt: first, retryReceipt: refused)
        let backend = ConvexBackend(transport: wire, token: "fixture-token")
        var draft = PhoneGroupPostDraft()
        draft.edit("First payload")
        let begun = draft.begin(for: selected)
        let operation = try #require(begun)
        let report = try await PhoneGroupPostDraft.follow(operation, backend: backend, current: { draft }, update: { draft = $0 })
        if first == refused {
            #expect(report == .notDelivered)
            #expect(draft.canEdit)
            draft.edit("Replacement")
            #expect(draft.begin(for: selected)?.operationId != operation.operationId)
        } else {
            #expect(report == .unconfirmed)
            #expect(try await PhoneGroupPostDraft.follow(operation, backend: backend, current: { draft }, update: { draft = $0 }) == .unconfirmed)
            #expect(!draft.canEdit)
            draft.edit("Replacement")
            #expect(draft.begin(for: selected) == operation)
        }
    }

    // Replace the scope while the original send is awaiting either the
    // mutation reply or the live mailbox receipt. Neither callback may edit
    // the original draft or the replacement's draft after that change.
    let pairing = Pairing(deploymentURL: URL(string: "https://fixture.invalid")!, token: "fixture-token")
    let newPairing = Pairing(deploymentURL: pairing.deploymentURL, token: "replacement-token")
    for loseEnqueueReply in [true, false] {
        for change in [(other, pairing, 1), (selected, newPairing, 1), (selected, pairing, 2)] {
            var scope = (selected, pairing, 1)
            let invalidate: @MainActor @Sendable () -> Void = { scope = change }
            let noop: @MainActor @Sendable () -> Void = {}
            let wire = RecoveryTransport(firstReceipt: refused,
                                         beforeEnqueue: loseEnqueueReply ? invalidate : noop,
                                         beforeReceipt: loseEnqueueReply ? noop : invalidate)
            let backend = ConvexBackend(transport: wire, token: "fixture-token")
            var draft = PhoneGroupPostDraft()
            draft.edit("Old operation")
            let begun = draft.begin(for: selected)
            let operation = try #require(begun)
            var writes = 0
            let result = try await PhoneGroupPostDraft.follow(operation, backend: backend, current: {
                scope == (selected, pairing, 1) ? draft : nil
            }, update: { writes += 1; draft = $0 })
            #expect(result == nil)
            #expect(writes == (loseEnqueueReply ? 1 : 2))
            #expect(draft.commandId == (loseEnqueueReply ? nil : "C1"))
            #expect(draft.begin(for: selected) == operation)
            #expect(!draft.canEdit)
            #expect(await wire.mutations.count == 1)
        }
    }
}

@Test func groupReadRedrawsOnlyAValidCurrentReplyOnTheSameSubscription() async throws {
    let replaced = UUID()
    let prior = detailJSON(requestId: request, events: #"[{"id":"old","text":"Old generation"}]"#)
    let wrong = detailJSON(requestId: replaced, locator: moved, events: #"[{"id":"moved","text":"Wrong owner"}]"#)
    let unavailable = """
        {"status":"unavailable","requestId":"\(replaced)"}
        """
    let first = detailJSON(requestId: replaced, events: #"[{"id":"first","text":"First"}]"#)
    let current = detailJSON(requestId: replaced, events: #"[{"id":"current","text":"Current"}]"#)
    let wire = RecoveryTransport(detail: [prior, wrong, first, prior, unavailable, prior, current], expectedRequest: replaced)
    let backend = ConvexBackend(transport: wire, token: "fixture-token")
    var read = PhoneGroupRead(locator: selected, requestId: replaced)
    var painted: [String?] = []
    var generations: [UUID?] = []
    for try await reply in backend.groupDetail(locator: selected, requestId: replaced) {
        read.receive(reply, now: now)
        painted.append(read.preview(now: now)?.events.first?.id)
        generations.append(read.accessId)
    }
    #expect(painted == [nil, nil, "first", "first", nil, nil, "current"])
    #expect(generations[2] != nil && generations[2] == generations[3] && generations[2] != generations[6])
    #expect(read.preview(now: Date(timeIntervalSince1970: 20)) == nil)
}

@MainActor @Test func groupRosterRenegotiatesAgainstTheSameBackendOnReconnect() async throws {
    let wire = RecoveryTransport()
    let backend = ConvexBackend(transport: wire, token: "fixture-token")
    var states: [PhoneGroupCapability?] = []
    await PhoneGroupCapability.follow(backend: backend, isCurrent: { true }, update: { state in
        states.append(state)
        if state == .legacy { wire.socket.continuation.yield(false); wire.socket.continuation.yield(true) }
        if state == .paired { wire.socket.continuation.yield(true) }
        if state == .unavailable { wire.socket.continuation.finish() }
    }, report: { Issue.record("Unexpected error: \($0)"); wire.socket.continuation.finish() })
    #expect(states == [nil, .legacy, nil, nil, .paired, nil, .unavailable])
    #expect(await wire.identityReads == 3)
}

private actor RecoveryTransport: ConvexTransport {
    let socket = AsyncStream<Bool>.makeStream()
    nonisolated let firstReceipt: String
    nonisolated let retryReceipt: String
    nonisolated let detail: [String]
    nonisolated let expectedRequest: UUID
    nonisolated let beforeEnqueue: @MainActor @Sendable () -> Void
    nonisolated let beforeReceipt: @MainActor @Sendable () -> Void
    private(set) var mutations: [[String: JSONValue]] = []
    private(set) var identityReads = 0

    init(firstReceipt: String = "null", retryReceipt: String = #"{"state":"done","result":{"outcome":"saved","eventId":"exact-saved"}}"#,
         detail: [String] = [], expectedRequest: UUID = request,
         beforeEnqueue: @escaping @MainActor @Sendable () -> Void = {}, beforeReceipt: @escaping @MainActor @Sendable () -> Void = {}) {
        self.firstReceipt = firstReceipt
        self.retryReceipt = retryReceipt
        self.detail = detail
        self.expectedRequest = expectedRequest
        self.beforeEnqueue = beforeEnqueue
        self.beforeReceipt = beforeReceipt
        socket.continuation.yield(true)
    }

    func mutation(_ name: String, _ args: [String: JSONValue]) async throws -> Data {
        #expect(name == "phone:actOnBotWorkspace")
        mutations.append(args)
        let id = mutations.count
        await beforeEnqueue()
        return Data("\"C\(id)\"".utf8)
    }

    func query(_ name: String, _ args: [String: JSONValue]) async throws -> Data {
        #expect(name == "phone:me")
        #expect(args == ["token": .string("fixture-token")])
        identityReads += 1
        return Data([#"{"name":"Device","apiVersion":999}"#, #"{"name":"Device","groupDetail":1}"#,
                     #"{"name":"Device","groupDetail":2}"#][identityReads - 1].utf8)
    }

    nonisolated func subscribe(_ name: String, _ args: [String: JSONValue]) -> AsyncThrowingStream<Data, Error> {
        return AsyncThrowingStream { sink in
            if name == "phone:command" {
                let id = args["commandId"]
                #expect(id == .string("C1") || id == .string("C2"))
                #expect(args == ["token": .string("fixture-token"), "commandId": id ?? .null])
                sink.yield(Data(#"{"state":"taken"}"#.utf8))
                let task = Task {
                    await beforeReceipt()
                    sink.yield(Data((id == .string("C1") ? firstReceipt : retryReceipt).utf8))
                    sink.finish()
                }
                sink.onTermination = { _ in task.cancel() }
                return
            } else {
                #expect(name == "phone:groupDetail")
                #expect(args == ["token": .string("fixture-token"), "runnerId": .string(selected.runnerId), "workspaceId": .string(selected.workspaceId),
                                 "epoch": .number(Double(selected.epoch)), "groupId": .string(selected.groupId), "requestId": .string(expectedRequest.uuidString)])
                for value in detail { sink.yield(Data(value.utf8)) }
            }
            sink.finish()
        }
    }

    nonisolated func connectionStates() -> AsyncStream<Bool> { socket.stream }
}

private actor GroupRouteTransport: ConvexTransport {
    var sent: [[String: JSONValue]] = []

    func mutation(_ name: String, _ args: [String: JSONValue]) async throws -> Data {
        #expect(name == "phone:actOnBotWorkspace")
        sent.append(args)
        if sent.count == 1 { throw TransportError.network("Simulated lost acknowledgement") }
        return Data(#""fixture-command""#.utf8)
    }

    func query(_ name: String, _ args: [String: JSONValue]) async throws -> Data { throw TransportError.server("Unexpected query") }

    nonisolated func subscribe(_ name: String, _ args: [String: JSONValue]) -> AsyncThrowingStream<Data, Error> {
        #expect(name == "phone:groupDetail")
        #expect(args == ["token": .string("fixture-token"), "runnerId": .string("owner-a"), "workspaceId": .string("workspace"),
                         "epoch": .number(3), "groupId": .string("a"), "requestId": .string(request.uuidString)])
        return AsyncThrowingStream { continuation in
            continuation.yield(Data(detailJSON().utf8))
            continuation.finish()
        }
    }

    nonisolated func connectionStates() -> AsyncStream<Bool> { AsyncStream { $0.finish() } }
}
