import Foundation
import Testing
@testable import ThreadbearKit

private let group = "10000000-0000-4000-8000-000000000000"
private let otherGroup = "20000000-0000-4000-8000-000000000000"
private let member = "30000000-0000-4000-8000-000000000000"
private let locator = PhoneGroupLocator(runnerId: "runner", workspaceId: "workspace", epoch: 7, groupId: group)!
private func eventId(_ n: Int) -> String { "40000000-0000-4000-8000-\(String(format: "%012d", n))" }

private final class HistoryTransport: ConvexTransport, @unchecked Sendable {
    struct Call: Sendable {
        var name: String
        var args: [String: JSONValue]
        var stream: AsyncThrowingStream<Data, Error>.Continuation
    }
    private let lock = NSLock()
    private var calls: [Call] = []
    private var identity = HistoryTransport.identity(groupHistory: "1")
    private var heldIdentity = false
    func all(_ name: String) -> [Call] {
        let endpoint = name.contains(":") ? name : "pairedGroupHistory:\(name)"
        return lock.withLock { calls.filter { $0.name == endpoint } }
    }

    static func identity(groupHistory: String?) -> String {
        let field = groupHistory.map { ",\"groupHistory\":\($0)" } ?? ""
        return """
        {"name":"Synthetic phone","apiVersion":999,"groupDetail":1,"threadBotDetail":1,"site":"https://test.invalid"\(field)}
        """
    }

    func advertise(_ literal: String?) { lock.withLock { identity = Self.identity(groupHistory: literal) } }
    func delayNextIdentity() { lock.withLock { heldIdentity = true } }

    func subscribe(_ name: String, _ args: [String: JSONValue]) -> AsyncThrowingStream<Data, Error> {
        let (stream, writer) = AsyncThrowingStream.makeStream(of: Data.self)
        lock.withLock { calls.append(.init(name: name, args: args, stream: writer)) }
        return stream
    }
    func mutation(_ name: String, _ args: [String: JSONValue]) async throws -> Data {
        // Use an uncancellable ack to exercise the real client's late-ACK guard.
        if name.hasSuffix(":cancel") {
            _ = subscribe(name, args)
            return Data("true".utf8)
        }
        return try await Task.detached { [self] in
            for try await data in subscribe(name, args) { return data }
            throw CancellationError()
        }.value
    }
    func query(_ name: String, _ args: [String: JSONValue]) async throws -> Data {
        guard name == "phone:me" else { throw CancellationError() }
        let immediate = lock.withLock {
            let held = heldIdentity
            heldIdentity = false
            return held ? nil : identity
        }
        if let immediate { return Data(immediate.utf8) }
        // A previous socket's identity answer can still arrive after replacement.
        return try await Task.detached { [self] in
            for try await data in subscribe(name, args) { return data }
            throw CancellationError()
        }.value
    }
    func connectionStates() -> AsyncStream<Bool> { AsyncStream { $0.finish() } }

    func send(_ name: String, _ value: String, at index: Int = 0) {
        all(name)[index].stream.yield(Data(value.utf8))
    }
    func available(_ generation: String = "rich-generation", at index: Int = 0, deadline: Date = .now.addingTimeInterval(30)) {
        send("authority", """
        {"state":"available","generation":"\(generation)","expiresAt":\(deadline.timeIntervalSince1970 * 1000)}
        """, at: index)
    }
    func page(_ entries: [Int], through: Int, older: String? = nil, groupId: String = group, at index: Int = 0) {
        let rows = entries.map { n in
            """
            {"id":"\(eventId(n))","seq":\(n),"at":"2026-11-12T13:00:00.000Z","kind":"member","memberId":"\(member)","text":"identical 本文"}
            """
        }.joined(separator: ",")
        let cursor = older.map { ",\"older\":\"\($0)\"" } ?? ""
        send("consume", """
        {"state":"ready","page":{"info":{"id":"\(groupId)","title":"Group","members":[{"id":"\(member)","name":"Bot","role":"Member"}],"adminId":null,"mode":"everyone","status":"idle","queued":0},"events":[\(rows)],"through":\(through)}\(cursor)}
        """, at: index)
    }
    func finishAll() {
        let captured = lock.withLock { calls }
        for call in captured { call.stream.finish() }
    }
}

@MainActor private final class VisitFixture {
    let wire = HistoryTransport()
    let visit: PhoneGroupHistoryVisit
    let scope = UUID()
    let backend: ConvexBackend
    var authorized = true
    private var observation = UUID()
    private var completedObservation: UUID?
    var latestFollowReturned: Bool { completedObservation == observation }
    init(timeout: Duration = .seconds(5)) {
        visit = PhoneGroupHistoryVisit(readTimeout: timeout)
        backend = ConvexBackend(transport: wire, token: "synthetic-phone")
    }
    func follow(_ scope: UUID? = nil) -> Task<Void, Never> {
        let observation = UUID()
        self.observation = observation
        return Task {
            defer { if self.observation == observation { self.completedObservation = observation } }
            guard let identity = try? await backend.me(), identity.groupDetail == .paired,
                  !Task.isCancelled, self.observation == observation, authorized else { return }
            await visit.follow(scope: scope ?? self.scope, supportsHistory: identity.supportsGroupHistory,
                               locator: locator, backend: backend, eventIds: [],
                               isCurrent: { self.authorized && self.observation == observation },
                               unauthorized: { _ in Issue.record("Unexpected auth failure") })
        }
    }
    func hasCompact(_ scope: UUID? = nil) -> Bool {
        if case .compact = visit.presentation(scope: scope ?? self.scope) { return true }
        return false
    }
    func closed(_ scope: UUID? = nil, now: Date = .now) -> Bool {
        if case .closed = visit.presentation(scope: scope ?? self.scope, now: now) { return true }
        return false
    }
    var snapshot: PhoneGroupHistoryVisit.Pager.Snapshot? {
        if case let .rich(snapshot) = visit.presentation(scope: scope) { return snapshot }
        return nil
    }
    func ready(_ id: String, index: Int = 0) async throws {
        try await eventually { self.wire.all("request").count > index }
        wire.send("request", "{\"state\":\"pending\",\"id\":\"\(id)\"}", at: index)
        try await eventually { self.wire.all("status").count > index }
        wire.send("status", "{\"state\":\"pending\"}", at: index)
        wire.send("status", "{\"state\":\"ready\"}", at: index)
        try await eventually { self.wire.all("consume").count > index }
    }
}

@MainActor private func eventually(_ condition: () -> Bool, source: SourceLocation = #_sourceLocation) async throws {
    let end = ContinuousClock.now + .seconds(2)
    while !condition(), ContinuousClock.now < end { try await Task.sleep(for: .milliseconds(1)) }
    try #require(condition(), sourceLocation: source)
}

@MainActor @Suite struct PhoneGroupHistoryVisitTests {
    @Test func omittedUnknownAndMalformedCapabilitiesKeepOrdinaryIdentityAndNeverProbe() async throws {
        for literal in [nil, "null", "false", "true", "\"1\"", "1.5", "2", "{}", "[]"] as [String?] {
            let f = VisitFixture()
            f.wire.advertise(literal)
            let identity = try await f.backend.me()
            #expect(identity.name == "Synthetic phone")
            #expect(identity.apiVersion == 999 && identity.groupDetail == .paired && identity.supportsThreadBotDetail)
            #expect(identity.site == "https://test.invalid")
            let watch = f.follow()
            defer { watch.cancel(); f.wire.finishAll() }
            try await eventually { f.hasCompact() || !f.wire.all("authority").isEmpty }
            #expect(f.hasCompact(), "Expected compact for \(literal ?? "omitted")")
            f.visit.earlier(scope: f.scope)
            #expect(f.wire.all("authority").isEmpty)
            #expect(f.wire.all("request").isEmpty)
        }
    }

    @Test func removedCapabilityKeepsLatchedBodiesClosedAndFencesLateIdentityAndConsume() async throws {
        let f = VisitFixture()
        let original = f.follow()
        defer { original.cancel(); f.wire.finishAll() }
        try await eventually { f.wire.all("authority").count == 1 }
        f.wire.available()
        try await f.ready("head_ticket")
        f.wire.page([4], through: 4, older: "head_ticket")
        try await eventually { f.snapshot?.events.map(\.id) == [eventId(4)] }
        f.visit.earlier(scope: f.scope)
        try await f.ready("late_ticket", index: 1)

        f.visit.suspend()
        f.wire.delayNextIdentity()
        let stale = f.follow(UUID())
        defer { stale.cancel() }
        try await eventually { f.wire.all("phone:me").count == 1 }
        #expect(Set(f.wire.all("phone:me")[0].args.keys) == ["token"])
        f.wire.advertise(nil)
        let replacementScope = UUID()
        let replacement = f.follow(replacementScope)
        defer { replacement.cancel() }
        // Neither the delayed positive identity nor the delayed page belongs to the replacement.
        f.wire.send("phone:me", HistoryTransport.identity(groupHistory: "1"))
        await stale.value
        f.wire.page([3], through: 4, at: 1)
        try await eventually { f.latestFollowReturned || f.wire.all("authority").count > 1 }
        try await eventually { f.wire.all("cancel").count == 1 && f.closed(replacementScope) }
        #expect(f.wire.all("cancel")[0].args["id"]?.string == "late_ticket")
        #expect(!f.hasCompact(replacementScope))
        #expect(f.snapshot == nil)
        #expect(f.wire.all("authority").count == 1)
        #expect(f.wire.all("request").count == 2)

        // A later literal positive is not itself permission to paint an old page.
        f.wire.advertise("1")
        let restored = f.follow()
        defer { restored.cancel() }
        try await eventually { f.wire.all("authority").count == 2 }
        #expect(f.snapshot == nil)
        f.wire.available(at: 1)
        try await f.ready("fresh_ticket", index: 2)
        #expect(f.snapshot == nil)
        f.wire.page([9], through: 9, at: 2)
        try await eventually { f.snapshot?.events.map(\.id) == [eventId(9)] }
    }

    @Test func absentAndMissingOnlyPermitCompactBeforeRichForThisVisit() async throws {
        let f = VisitFixture()
        let original = f.follow()
        defer { original.cancel(); f.wire.finishAll() }
        try await eventually { f.wire.all("authority").count == 1 }
        f.wire.send("authority", "{\"state\":\"unavailable\"}")
        try await eventually { f.hasCompact() }
        #expect(f.wire.all("request").isEmpty)
        f.wire.available()
        try await f.ready("head_ticket")
        f.wire.page([2], through: 2, older: "head_ticket")
        try await eventually { f.snapshot?.events.map(\.id) == [eventId(2)] }
        f.wire.send("authority", "{\"state\":\"unavailable\"}")
        try await eventually { f.closed() }
        f.wire.available() // A withdrawn generation is not resurrected on this watch.
        original.cancel()
        f.visit.suspend()
        let freshScope = UUID()
        let reconnected = f.follow(freshScope)
        defer { reconnected.cancel() }
        try await eventually { f.wire.all("authority").count == 2 }
        f.wire.send("authority", "{\"state\":\"unavailable\"}", at: 1) // cached old compact result
        f.wire.all("authority")[1].stream.finish(throwing: TransportError.server("Could not find public function for 'pairedGroupHistory:authority'."))
        await reconnected.value
        #expect(f.closed(freshScope))
        #expect(!f.hasCompact(freshScope))
        #expect(f.snapshot == nil)
        #expect(f.wire.all("request").count == 1)

        let reopened = VisitFixture()
        let reopenedWatch = reopened.follow()
        defer { reopenedWatch.cancel(); reopened.wire.finishAll() }
        try await eventually { reopened.wire.all("authority").count == 1 }
        reopened.wire.all("authority")[0].stream.finish(throwing: TransportError.server("Could not find public function for 'pairedGroupHistory:authority'."))
        await reopenedWatch.value
        #expect(reopened.hasCompact())
    }

    @Test func oneOlderPageUsesOpaqueTicketAndExactFrozenAnchor() async throws {
        let f = VisitFixture()
        let watch = f.follow()
        defer { watch.cancel(); f.wire.finishAll() }
        try await eventually { f.wire.all("authority").count == 1 }
        f.wire.available()
        try await f.ready("head_ticket")
        f.wire.page([3, 4], through: 4, older: "head_ticket")
        try await eventually { f.visit.action(scope: f.scope) == .earlier }
        f.visit.earlier(scope: f.scope)
        f.visit.earlier(scope: f.scope)
        #expect(f.visit.action(scope: f.scope) == .loading)
        try await f.ready("previous_ticket", index: 1)
        f.wire.send("status", "{\"state\":\"ready\"}", at: 1)
        f.wire.send("status", "{\"state\":\"unavailable\"}", at: 1) // consume can invalidate status before its ACK
        f.wire.page([1, 2], through: 4, at: 1)
        try await eventually { f.snapshot?.events.count == 4 }
        let snapshot = try #require(f.snapshot)
        #expect(snapshot.events.map(\.id) == [1, 2, 3, 4].map(eventId))
        #expect(Set(snapshot.events.map(\.text)) == ["identical 本文"])
        #expect(snapshot.olderAnchor?.eventId == eventId(3))
        #expect(snapshot.through == 4)
        #expect(snapshot.appendedCount == 0)
        #expect(f.visit.action(scope: f.scope) == nil)
        let requests = f.wire.all("request")
        #expect(requests.count == 2)
        #expect(f.wire.all("consume").count == 2)
        #expect(f.wire.all("cancel").isEmpty)
        #expect(Set(requests[0].args.keys) == ["token", "locator", "generation", "requestId"])
        #expect(Set(requests[1].args.keys) == ["token", "locator", "generation", "requestId", "cursor"])
        #expect(requests[1].args["cursor"]?.string == "head_ticket")
        #expect(requests[0].args["requestId"]?.string != requests[1].args["requestId"]?.string)
        #expect(requests[1].args["requestId"]?.string == snapshot.olderAnchor?.requestId.uuidString)
        #expect(requests[1].args["generation"]?.string == "rich-generation")
        let selected = try #require(requests[1].args["locator"])
        #expect(selected["runnerId"]?.string == "runner")
        #expect(selected["workspaceId"]?.string == "workspace")
        #expect(selected["epoch"] == .number(7))
        #expect(selected["groupId"]?.string == group)
        for name in ["status", "consume"] {
            let call = f.wire.all(name)[1]
            #expect(Set(call.args.keys) == ["token", "locator", "id"])
            #expect(call.args["id"]?.string == "previous_ticket")
            #expect(call.args["token"]?.string == "synthetic-phone")
        }
    }

    @Test func cancelledEnqueueAndConsumeCleanUpTheOriginalTicketAndIgnoreLateData() async throws {
        let f = VisitFixture()
        let old = f.follow()
        defer { old.cancel(); f.wire.finishAll() }
        try await eventually { f.wire.all("authority").count == 1 }
        f.wire.available()
        try await eventually { f.wire.all("request").count == 1 }
        f.visit.suspend() // Background or socket change, before ack.
        let next = f.follow() // Details can return to the same ordinary access ID.
        defer { next.cancel() }
        try await eventually { f.wire.all("authority").count == 2 }
        old.cancel()
        await old.value // A cancelled watch's cleanup must not clear its replacement.
        f.wire.available(at: 1)
        f.wire.send("request", "{\"state\":\"pending\",\"id\":\"stale_ticket\"}")
        try await eventually { f.wire.all("cancel").count == 1 && f.wire.all("request").count == 2 }
        #expect(f.wire.all("status").isEmpty)
        #expect(f.wire.all("cancel")[0].args["id"]?.string == "stale_ticket")
        #expect(f.wire.all("cancel")[0].args["locator"]?["groupId"]?.string == group)
        f.wire.send("request", "{\"state\":\"pending\",\"id\":\"live_ticket\"}", at: 1)
        try await eventually { f.wire.all("status").count == 1 }
        f.wire.send("status", "{\"state\":\"ready\"}")
        try await eventually { f.wire.all("consume").count == 1 }
        f.wire.send("authority", "{\"state\":\"unavailable\"}", at: 1)
        try await eventually { f.wire.all("cancel").count == 2 && f.closed() }
        #expect(f.wire.all("cancel")[1].args["id"]?.string == "live_ticket")
        f.wire.page([3], through: 3)
        next.cancel()
        await next.value
        #expect(f.snapshot == nil)
        #expect(!f.hasCompact())
    }

    @Test func latestAndEarlierRetryTheirOwnReadsAfterAGap() async throws {
        let f = VisitFixture()
        let watch = f.follow()
        defer { watch.cancel(); f.wire.finishAll() }
        try await eventually { f.wire.all("authority").count == 1 }
        f.wire.available()
        try await f.ready("head_ticket")
        f.wire.page([8], through: 8, older: "head_ticket")
        try await eventually { f.visit.action(scope: f.scope) == .earlier }
        let timeline = try #require(f.visit.timelineId(scope: f.scope))
        f.visit.refresh(scope: f.scope, eventIds: [eventId(20)])
        try await f.ready("gap_ticket", index: 1)
        f.wire.page([19, 20], through: 20, older: "gap_ticket", at: 1)
        try await eventually { f.snapshot?.gapThrough == 20 }
        #expect(f.visit.timelineId(scope: f.scope) == timeline)
        #expect(f.visit.action(scope: f.scope) == .earlier)
        #expect(f.snapshot?.events.map(\.id) == [eventId(8)])

        f.visit.earlier(scope: f.scope)
        try await f.ready("older_attempt", index: 2)
        f.wire.send("consume", "{\"state\":\"try-again\"}", at: 2)
        try await eventually { f.visit.action(scope: f.scope) == .retry }
        f.visit.earlier(scope: f.scope)
        try await f.ready("older_retry", index: 3)
        f.wire.page([7], through: 8, older: "older_retry", at: 3)
        try await eventually { f.snapshot?.events.map(\.id) == [7, 8].map(eventId) }
        #expect(f.snapshot?.gapThrough == 20 && f.snapshot?.older?.token == "older_retry")
        #expect(f.visit.timelineId(scope: f.scope) == timeline)

        f.visit.latest(scope: UUID()) // A stale route cannot dispatch this action.
        #expect(f.visit.action(scope: f.scope) == .earlier)
        f.visit.latest(scope: f.scope)
        f.visit.latest(scope: f.scope)
        try await f.ready("latest_attempt", index: 4)
        f.wire.send("consume", "{\"state\":\"try-again\"}", at: 4)
        try await eventually { f.visit.latestAction(scope: f.scope) == .retry }
        #expect(f.snapshot?.events.map(\.id) == [7, 8].map(eventId) && f.snapshot?.gapThrough == 20)
        #expect(f.visit.timelineId(scope: f.scope) == timeline)
        #expect(f.visit.action(scope: f.scope) == .earlier)
        f.visit.earlier(scope: f.scope)
        try await f.ready("oldest", index: 5)
        f.wire.page([6], through: 8, at: 5)
        try await eventually { f.snapshot?.events.map(\.id) == [6, 7, 8].map(eventId) }
        #expect(f.visit.action(scope: f.scope) == nil)
        #expect(f.visit.latestAction(scope: f.scope) == .available)
        f.visit.latest(scope: f.scope)
        try await f.ready("latest_retry", index: 6)
        #expect(f.visit.latestAction(scope: f.scope) == .loading)
        #expect(f.visit.action(scope: f.scope) == nil)
        f.wire.page([20, 21], through: 21, older: "latest_retry", at: 6)
        try await eventually { f.snapshot?.events.map(\.id) == [20, 21].map(eventId) }
        #expect(f.snapshot?.gapThrough == nil && f.snapshot?.older?.token == "latest_retry")
        #expect(f.visit.timelineId(scope: f.scope) != timeline)
        let requests = f.wire.all("request")
        #expect(requests.count == 7)
        #expect(requests.map { $0.args["cursor"]?.string } == [nil, nil, "head_ticket", "head_ticket", nil, "older_retry", nil])
        #expect(Set(requests.compactMap { $0.args["requestId"]?.string }).count == 7)
        #expect(Set(requests.compactMap { $0.args["generation"]?.string }) == ["rich-generation"])
    }

    @Test func expiryAndForeignDeliveryFailClosedWithoutCompact() async throws {
        let f = VisitFixture()
        let watch = f.follow()
        defer { watch.cancel(); f.wire.finishAll() }
        try await eventually { f.wire.all("authority").count == 1 }
        let deadline = Date.now.addingTimeInterval(0.4)
        f.wire.available(deadline: deadline)
        try await f.ready("head_ticket")
        f.wire.page([3], through: 3)
        try await eventually { f.snapshot?.events.count == 1 }
        #expect(f.closed(now: deadline.addingTimeInterval(0.001)))
        try await eventually { f.closed() } // timer, with no new backend event
        f.wire.available()
        f.wire.available("replacement-generation")
        try await f.ready("new_ticket", index: 1)
        f.wire.page([8], through: 8, groupId: otherGroup, at: 1)
        try await eventually { f.closed() && f.wire.all("cancel").count == 1 }
        #expect(f.snapshot == nil)
        #expect(!f.hasCompact())
    }

    @Test func invalidCursorReloadsNetworkRetryPreservesOnlyAuthorizedPage() async throws {
        let f = VisitFixture()
        let watch = f.follow()
        defer { watch.cancel(); f.wire.finishAll() }
        try await eventually { f.wire.all("authority").count == 1 }
        f.wire.available()
        try await f.ready("head_ticket")
        f.wire.page([8], through: 8, older: "head_ticket")
        try await eventually { f.visit.action(scope: f.scope) == .earlier }
        f.visit.earlier(scope: f.scope)
        try await eventually { f.wire.all("request").count == 2 }
        f.wire.send("request", "{\"state\":\"try-again\"}", at: 1)
        try await eventually { f.visit.action(scope: f.scope) == .retry }
        #expect(f.snapshot?.events.map(\.id) == [eventId(8)])
        f.visit.earlier(scope: f.scope)
        try await eventually { f.wire.all("request").count == 3 }
        #expect(f.wire.all("request")[2].args["cursor"]?.string == "head_ticket")
        f.wire.send("request", "{\"state\":\"invalid-cursor\"}", at: 2)
        try await eventually { f.visit.action(scope: f.scope) == .reload }
        #expect(f.snapshot == nil)
        f.visit.earlier(scope: f.scope)
        try await eventually { f.wire.all("request").count == 4 }
        #expect(f.wire.all("request")[3].args["cursor"] == nil)
        f.wire.send("request", "{\"state\":\"unavailable\"}", at: 3)
        try await eventually { f.closed() }
        #expect(!f.hasCompact())
    }
}
