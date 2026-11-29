import Foundation
import Testing
@testable import ThreadbearKit

private struct HistoryRow: PhoneGroupHistoryRow, Equatable {
    let id: String
    let seq: Int
    let text = "Same text"
}

private typealias Pager = PhoneGroupHistoryPager<HistoryRow>
private let now = Date(timeIntervalSince1970: 10)
private let expiry = Date(timeIntervalSince1970: 20)
private let locator = PhoneGroupLocator(runnerId: "owner", workspaceId: "workspace", epoch: 3, groupId: "group")!
private let generation = UUID()
private let token = " opaque:+/=[] "

private func selection(_ locator: PhoneGroupLocator = locator, pairing: String = "pair\u{00E9}",
                       generation: UUID = generation, authority: String = "lease", expiresAt: Date = expiry) -> Pager.Selection {
    .init(locator: locator, pairingId: pairing, generation: generation, authorityGeneration: authority, expiresAt: expiresAt)
}

private func row(_ seq: Int, id: String? = nil) -> HistoryRow { .init(id: id ?? "event-\(seq)", seq: seq) }

private func page(_ through: Int, _ events: [HistoryRow], token: String? = nil,
                  locator: PhoneGroupLocator = locator) -> Pager.Page {
    .init(locator: locator, through: through, events: events, continuationToken: token)
}

private func request(_ pager: inout Pager, _ load: Pager.Load, for selected: Pager.Selection, id: UUID = UUID()) throws -> Pager.Request {
    let attempt = pager.begin(load, for: selected, requestId: id, now: now)
    return try #require(attempt)
}

private func reading(_ selected: Pager.Selection = selection()) throws -> Pager {
    var pager = Pager()
    pager.select(selected, now: now)
    let head = try request(&pager, .head, for: selected)
    pager.receive(page(30, [row(21), row(29)], token: token, locator: selected.locator), for: head, now: now)
    return pager
}

@Test func groupHistoryPagesOneAtATimeToOldestWithExactBoundaryAndAnchor() throws {
    let selected = selection()
    var pager = Pager()
    #expect(pager.begin(.head, for: selected, requestId: UUID(), now: now) == nil)
    pager.select(selected, now: now)
    #expect(pager.begin(.older, for: selected, requestId: UUID(), now: now) == nil)
    pager = try reading()
    let older = try request(&pager, .older, for: selected)
    guard case let .older(cursor) = older.kind else { Issue.record("Expected older request"); return }
    #expect(cursor.through == 30 && cursor.beforeSeq == 21 && cursor.beforeId == "event-21")
    #expect(Array(cursor.token.utf8) == Array(token.utf8))
    #expect(pager.begin(.older, for: selected, requestId: UUID(), now: now) == nil)
    #expect(pager.begin(.head, for: selected, requestId: UUID(), now: now) == nil)
    pager.receive(page(30, [row(2), row(20)], token: "next%2F"), for: older, now: now)
    let firstPrepend = try #require(pager.snapshot(for: selected, now: now))
    #expect(firstPrepend.events.map(\.seq) == [2, 20, 21, 29])
    #expect(firstPrepend.through == 30 && firstPrepend.appendedCount == 0)
    #expect(firstPrepend.olderAnchor?.eventId == "event-21" && firstPrepend.olderAnchor?.requestId == older.requestId)
    #expect(firstPrepend.older?.beforeSeq == 2 && firstPrepend.older?.beforeId == "event-2")
    #expect(firstPrepend.older?.token == "next%2F")
    let next = try request(&pager, .older, for: selected)
    let nextCursor = try #require(firstPrepend.older)
    #expect(next.kind == .older(nextCursor))
    pager.receive(page(30, [row(1)]), for: next, now: now)
    let oldest = try #require(pager.snapshot(for: selected, now: now))
    #expect(oldest.events.map(\.seq) == [1, 2, 20, 21, 29])
    #expect(oldest.older == nil && pager.pending == nil && pager.failure == nil)
    #expect(oldest.olderAnchor?.eventId == "event-2" && oldest.olderAnchor?.requestId == next.requestId)
    #expect(firstPrepend.olderAnchor?.eventId == "event-21")
    #expect(pager.begin(.older, for: selected, requestId: UUID(), now: now) == nil)
}

@Test func groupHistoryRefreshCanKeepJoiningAtTheDisplayedTailPastTheFrozenTail() throws {
    let selected = selection()
    var pager = try reading()
    let older = try request(&pager, .older, for: selected)
    pager.receive(page(30, [row(20)], token: "older"), for: older, now: now)
    let before = try #require(pager.snapshot(for: selected, now: now))
    let refresh = try request(&pager, .head, for: selected)
    pager.receive(page(34, [row(29), row(33)], token: "new-head"), for: refresh, now: now)
    let after = try #require(pager.snapshot(for: selected, now: now))
    #expect(after.events.map(\.seq) == [20, 21, 29, 33] && after.appendedCount == 1)
    #expect(after.through == 30 && after.latestThrough == 34)
    #expect(after.older == before.older && after.olderAnchor == before.olderAnchor)
    let next = try request(&pager, .head, for: selected)
    pager.receive(page(42, [row(33), row(42)], token: "advanced-head"), for: next, now: now)
    let joined = try #require(pager.snapshot(for: selected, now: now))
    #expect(joined.events.map(\.seq) == [20, 21, 29, 33, 42] && joined.appendedCount == 1)
    #expect(joined.through == 30 && joined.latestThrough == 42)
    #expect(joined.older == before.older && joined.olderAnchor == before.olderAnchor)
}

@Test func groupHistoryKeepsOnlyTheReadingWindowWhenTheHeadPassesItsTail() throws {
    let selected = selection()
    var pager = try reading()
    let older = try request(&pager, .older, for: selected)
    pager.receive(page(30, [row(20)], token: "earlier"), for: older, now: now)
    let before = try #require(pager.snapshot(for: selected, now: now))
    for through in [60, 80] {
        let head = try request(&pager, .head, for: selected)
        pager.receive(page(through, [row(through - 3), row(through - 1)], token: "far-head"), for: head, now: now)
        let gapped = try #require(pager.snapshot(for: selected, now: now))
        #expect(gapped.events == before.events && gapped.appendedCount == 0)
        #expect(gapped.through == before.through && gapped.latestThrough == before.latestThrough)
        #expect(gapped.older == before.older && gapped.olderAnchor == before.olderAnchor)
        #expect(gapped.gapThrough == through)
    }
    for load: Pager.Load in [.head, .reload] {
        var rejected = pager
        let head = try request(&rejected, load, for: selected)
        rejected.receive(page(79, [row(77), row(78)], token: "regressed-head"), for: head, now: now)
        #expect(rejected.failure == .malformed && rejected.snapshot(for: selected, now: now) == nil)
    }
    let next = try request(&pager, .older, for: selected)
    let edge = try #require(before.older)
    #expect(next.kind == .older(edge))
    var invalidated = pager
    invalidated.fail(.invalidCursor, for: next, now: now)
    #expect(invalidated.snapshot(for: selected, now: now) == nil && invalidated.failure == .invalidCursor)
    var expired = pager
    expired.expire(now: expiry)
    #expect(expired.snapshot(for: selected, now: now) == nil && expired.failure == .accessLost && expired.pending == nil)
    pager.receive(page(30, [row(3)]), for: next, now: now)
    let exhausted = try #require(pager.snapshot(for: selected, now: now))
    #expect(exhausted.events.map(\.seq) == [3, 20, 21, 29] && exhausted.older == nil)
    #expect(exhausted.olderAnchor?.requestId == next.requestId && exhausted.gapThrough == 80)
    let covering = try request(&pager, .head, for: selected)
    pager.receive(page(81, [row(29), row(77), row(79)], token: "covering"), for: covering, now: now)
    let stillGapped = try #require(pager.snapshot(for: selected, now: now))
    #expect(stillGapped.events == exhausted.events && stillGapped.older == nil && stillGapped.gapThrough == 81)
    let reload = try request(&pager, .reload, for: selected)
    pager.receive(page(82, [row(78), row(81)], token: "reload"), for: reload, now: now)
    let reloaded = try #require(pager.snapshot(for: selected, now: now))
    #expect(reloaded.events.map(\.seq) == [78, 81] && reloaded.through == 82 && reloaded.latestThrough == 82)
    #expect(reloaded.older?.token == "reload" && reloaded.olderAnchor == nil && reloaded.appendedCount == 0 && reloaded.gapThrough == nil)
}

@Test func groupHistoryRejectsUnboundedOrConflictingHeadsRatherThanTreatingThemAsGaps() throws {
    let selected = selection()
    for bad in [page(60, [row(57), row(59)]),
                page(60, [row(57, id: "event-21"), row(59)], token: "reused-id"),
                page(60, [row(29, id: "changed-id"), row(59)], token: "mismatch")] {
        var pager = try reading()
        let head = try request(&pager, .head, for: selected)
        pager.receive(bad, for: head, now: now)
        #expect(pager.failure == .malformed && pager.snapshot(for: selected, now: now) == nil)
    }
}

@Test func groupHistoryIgnoresLateSuccessAndFailureAcrossEverySelectionFence() throws {
    let original = selection()
    var pager = try reading()
    let requestID = UUID()
    let stale = try request(&pager, .older, for: original, id: requestID)
    let replacements = [
        selection(.init(runnerId: "other", workspaceId: "workspace", epoch: 3, groupId: "group")!),
        selection(.init(runnerId: "owner", workspaceId: "other", epoch: 3, groupId: "group")!),
        selection(.init(runnerId: "owner", workspaceId: "workspace", epoch: 4, groupId: "group")!),
        selection(.init(runnerId: "owner", workspaceId: "workspace", epoch: 3, groupId: "other")!),
        selection(pairing: "other"), selection(pairing: "paire\u{0301}"), selection(authority: "new-lease"),
        selection(generation: UUID()), // foreground
        selection(generation: UUID()), // socket replacement
    ]
    for replacement in replacements {
        var current = pager
        current.select(replacement, now: now)
        #expect(current.snapshot(for: replacement, now: now) == nil && current.pending == nil)
        #expect(current.begin(.head, for: original, requestId: UUID(), now: now) == nil)
        let head = try request(&current, .head, for: replacement)
        current.receive(page(30, [row(21), row(29)], token: token, locator: replacement.locator), for: head, now: now)
        let active = try request(&current, .older, for: replacement, id: requestID)
        current.receive(page(30, [row(20)]), for: stale, now: now)
        current.fail(.accessLost, for: stale, now: now)
        #expect(current.pending == active && current.failure == nil)
        #expect(current.snapshot(for: original, now: now) == nil)
        #expect(current.snapshot(for: replacement, now: now)?.events.map(\.seq) == [21, 29])
    }
    pager.select(nil, now: now)
    pager.receive(page(30, [row(20)]), for: stale, now: now)
    #expect(pager.snapshot(for: original, now: now) == nil && pager.pending == nil)
}

@Test func groupHistoryDistinguishesRetryInvalidCursorAndLostAccess() throws {
    let selected = selection()
    var pager = try reading()
    let first = try request(&pager, .older, for: selected)
    pager.fail(.network, for: first, now: now)
    #expect(pager.failure == .network && pager.pending == nil)
    #expect(pager.snapshot(for: selected, now: now)?.events.map(\.seq) == [21, 29])
    let retry = try request(&pager, .older, for: selected)
    #expect(retry.kind == first.kind && retry.requestId != first.requestId)
    pager.receive(page(30, [row(20)]), for: first, now: now)
    #expect(pager.pending == retry)
    pager.fail(.invalidCursor, for: retry, now: now)
    #expect(pager.failure == .invalidCursor && pager.snapshot(for: selected, now: now) == nil)
    #expect(pager.begin(.older, for: selected, requestId: UUID(), now: now) == nil)
    let fresh = try request(&pager, .head, for: selected)
    pager.receive(page(31, [row(30)], token: "fresh"), for: fresh, now: now)
    #expect(pager.snapshot(for: selected, now: now)?.events.map(\.seq) == [30])
    let revoked = try request(&pager, .older, for: selected)
    pager.fail(.accessLost, for: revoked, now: now)
    pager.select(selected, now: now)
    #expect(pager.failure == .accessLost && pager.snapshot(for: selected, now: now) == nil)
    #expect(pager.begin(.head, for: selected, requestId: UUID(), now: now) == nil)
}

@Test func groupHistoryExpiryHidesRowsAndCannotAcceptAnInFlightPageAtTheDeadline() throws {
    let selected = selection()
    var pager = try reading()
    let older = try request(&pager, .older, for: selected)
    #expect(pager.snapshot(for: selected, now: expiry) == nil)
    var timer = pager
    timer.expire(now: expiry)
    #expect(timer.pending == nil && timer.failure == .accessLost)
    #expect(timer.snapshot(for: selected, now: now) == nil)
    pager.receive(page(30, [row(20)]), for: older, now: expiry)
    #expect(pager.failure == .accessLost && pager.pending == nil)
    #expect(pager.snapshot(for: selected, now: now) == nil)
    #expect(pager.begin(.head, for: selected, requestId: UUID(), now: expiry) == nil)
}

@Test func groupHistoryRejectsMalformedCurrentPagesAndAcceptsEmptyExhaustion() throws {
    let selected = selection()
    let foreign = PhoneGroupLocator(runnerId: "owner", workspaceId: "workspace", epoch: 3, groupId: "other")!
    let malformed = [page(30, [row(20)], locator: foreign), page(31, [row(20)]), page(30, [row(21)]),
                     page(30, [row(0)]), page(30, [row(20, id: "event-29")]), page(30, [row(20, id: "")]),
                     page(30, [row(19), row(19, id: "other")]), page(30, [row(20), row(19)]),
                     page(30, [row(19), row(20, id: "event-19")]), page(30, [row(20)], token: ""),
                     page(30, [], token: "empty-page-token")]
    for bad in malformed {
        var pager = try reading()
        let older = try request(&pager, .older, for: selected)
        pager.receive(bad, for: older, now: now)
        #expect(pager.failure == .malformed && pager.pending == nil)
        #expect(pager.snapshot(for: selected, now: now) == nil)
        #expect(pager.begin(.head, for: selected, requestId: UUID(), now: now) == nil)
    }
    for bad in [page(29, [row(21), row(29)]), page(31, [row(21), row(31)]),
                page(31, [row(21), row(25), row(29), row(31)]), page(31, [row(29, id: "event-21"), row(31)])] {
        var pager = try reading()
        let head = try request(&pager, .head, for: selected)
        pager.receive(bad, for: head, now: now)
        #expect(pager.failure == .malformed && pager.snapshot(for: selected, now: now) == nil)
    }
    for bad in [page(-1, []), page(9_007_199_254_740_992, []), page(20, [row(21)]), page(21, (1...21).map { row($0) })] {
        var pager = Pager()
        pager.select(selected, now: now)
        let head = try request(&pager, .head, for: selected)
        pager.receive(bad, for: head, now: now)
        #expect(pager.failure == .malformed && pager.snapshot(for: selected, now: now) == nil)
    }
    var pager = try reading()
    let older = try request(&pager, .older, for: selected)
    pager.receive(page(30, []), for: older, now: now)
    let exhausted = try #require(pager.snapshot(for: selected, now: now))
    #expect(exhausted.events.map(\.seq) == [21, 29] && exhausted.older == nil)
    #expect(exhausted.olderAnchor?.eventId == "event-21" && exhausted.olderAnchor?.requestId == older.requestId)
    #expect(pager.failure == nil)
}
