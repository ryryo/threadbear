import Foundation

/// Immutable display rows from a validated selected-Group response, not mirror or Thread rows.
public protocol PhoneGroupHistoryRow: Sendable {
    var id: String { get }
    var seq: Int { get }
}

private extension String {
    // Swift String equality allows canonical equivalents; wire identities do not.
    func matchesHistoryID(_ other: String) -> Bool { utf8.elementsEqual(other.utf8) }
}

private extension PhoneGroupLocator {
    func matchesHistoryLocator(_ other: Self) -> Bool {
        epoch == other.epoch && runnerId.matchesHistoryID(other.runnerId) && workspaceId.matchesHistoryID(other.workspaceId)
            && groupId.matchesHistoryID(other.groupId)
    }
}

/// In-memory state for one authorized Group history read. This is not a wire DTO.
/// The adapter owns validation of the wire envelope and visibility authority, cancellation,
/// and the expiry timer. Discard selection on hide/disconnect and use a fresh local
/// generation on foreground/socket replacement, even for the same server generation.
public struct PhoneGroupHistoryPager<Row: PhoneGroupHistoryRow>: Sendable {
    public struct Selection: Equatable, Sendable {
        public let locator: PhoneGroupLocator
        public let pairingId: String // Local, non-credential identity.
        public let generation: UUID // Local read lifetime.
        public let authorityGeneration: String // Leave the observed server generation unchanged.
        public let expiresAt: Date // Effective deadline of the selected authority, not a page timestamp.

        public init(locator: PhoneGroupLocator, pairingId: String, generation: UUID, authorityGeneration: String, expiresAt: Date) {
            self.locator = locator
            self.pairingId = pairingId
            self.generation = generation
            self.authorityGeneration = authorityGeneration
            self.expiresAt = expiresAt
        }

        public static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.locator.matchesHistoryLocator(rhs.locator) && lhs.pairingId.matchesHistoryID(rhs.pairingId)
                && lhs.generation == rhs.generation && lhs.authorityGeneration.matchesHistoryID(rhs.authorityGeneration)
                && lhs.expiresAt == rhs.expiresAt
        }

        fileprivate func valid(at now: Date) -> Bool {
            !pairingId.isEmpty && !authorityGeneration.isEmpty && expiresAt.timeIntervalSince1970.isFinite && now < expiresAt
        }
    }

    public struct Cursor: Equatable, Sendable {
        public let through: Int
        public let beforeSeq: Int
        public let beforeId: String
        public let token: String // Only this opaque value goes back to the transport.
    }

    public struct Page: Sendable {
        public let locator: PhoneGroupLocator
        public let through: Int
        public let events: [Row] // Oldest first.
        public let continuationToken: String?

        public init(locator: PhoneGroupLocator, through: Int, events: [Row], continuationToken: String?) {
            self.locator = locator
            self.through = through
            self.events = events
            self.continuationToken = continuationToken
        }

        fileprivate var older: Cursor? {
            guard let continuationToken, let oldest = events.first else { return nil }
            return Cursor(through: through, beforeSeq: oldest.seq, beforeId: oldest.id, token: continuationToken)
        }
    }

    public enum Load: Sendable { case head, older, reload }
    public enum Failure: Equatable, Sendable { case network, invalidCursor, accessLost, malformed }

    public struct Request: Equatable, Sendable {
        public enum Kind: Equatable, Sendable { case head(reload: Bool), older(Cursor) }
        public let selection: Selection
        public let requestId: UUID
        public let kind: Kind
    }

    public struct Anchor: Equatable, Sendable {
        public let eventId: String
        public let requestId: UUID
    }

    public struct Snapshot: Sendable {
        public let events: [Row]
        public let through: Int // Frozen for all requests on the current older boundary.
        public let latestThrough: Int // Latest watermark joined to the displayed window.
        public let gapThrough: Int? // Highest head watermark since a gap; no bodies or count.
        public let older: Cursor?
        public let olderAnchor: Anchor?
        public let appendedCount: Int // Newly appended rows on the last accepted update, never older rows.
    }

    private var selection: Selection?
    private var displayed: Snapshot?
    public private(set) var pending: Request?
    public private(set) var failure: Failure?

    public init() {}

    /// Pass nil when the exact selection is no longer authorized or visible. Only
    /// the current authority observation may install a selection; an old watch may not.
    public mutating func select(_ next: Selection?, now: Date) {
        if selection != next {
            selection = next
            discard(failure: nil)
        }
        expire(now: now)
    }

    /// Extend the same uninterrupted observation without replacing its frozen cursor or in-flight request.
    mutating func renew(_ next: Selection, now: Date) {
        guard let selection, selection.valid(at: now), next.valid(at: now),
              selection.locator.matchesHistoryLocator(next.locator), selection.pairingId.matchesHistoryID(next.pairingId),
              selection.generation == next.generation, selection.authorityGeneration.matchesHistoryID(next.authorityGeneration)
        else { select(next, now: now); return }
        self.selection = next
    }

    public mutating func expire(now: Date) {
        if let selection, !selection.valid(at: now) { discard(failure: .accessLost) }
    }

    /// Consult the current selection and time when rendering, even if the expiry timer was delayed.
    public func snapshot(for selection: Selection, now: Date) -> Snapshot? {
        self.selection == selection && selection.valid(at: now) ? displayed : nil
    }

    /// Supply a fresh request ID on every attempt, including retries. Return the
    /// entire issued request unchanged with the outcome, even after cancellation.
    public mutating func begin(_ load: Load, for selection: Selection, requestId: UUID, now: Date) -> Request? {
        guard self.selection == selection else { return nil }
        expire(now: now)
        guard pending == nil, failure != .accessLost, failure != .malformed else { return nil }
        let kind: Request.Kind
        switch load {
        case .head: kind = .head(reload: false)
        case .reload: kind = .head(reload: true)
        case .older:
            guard let cursor = displayed?.older else { return nil }
            kind = .older(cursor)
        }
        let request = Request(selection: selection, requestId: requestId, kind: kind)
        pending = request
        failure = nil
        return request
    }

    public mutating func fail(_ failure: Failure, for request: Request, now: Date) {
        guard settle(request, now: now) else { return }
        if failure == .network { self.failure = failure }
        else { discard(failure: failure) }
    }

    public mutating func receive(_ page: Page, for request: Request, now: Date) {
        guard settle(request, now: now) else { return }
        guard page.locator.matchesHistoryLocator(request.selection.locator), Self.valid(page) else { discard(failure: .malformed); return }
        switch request.kind {
        case let .head(reload):
            guard let next = Self.head(page, replacing: displayed, reload: reload) else { discard(failure: .malformed); return }
            displayed = next
        case let .older(cursor):
            guard let current = displayed, page.through == cursor.through,
                  page.events.last.map({ $0.seq < cursor.beforeSeq }) ?? true else { discard(failure: .malformed); return }
            let knownIDs = Set(current.events.map(\.id))
            guard !page.events.contains(where: { knownIDs.contains($0.id) }) else { discard(failure: .malformed); return }
            // Even an empty terminal result removes the paging control above this row.
            let anchor = Anchor(eventId: cursor.beforeId, requestId: request.requestId)
            displayed = Snapshot(events: page.events + current.events, through: current.through,
                                 latestThrough: current.latestThrough, gapThrough: current.gapThrough,
                                 older: page.older, olderAnchor: anchor, appendedCount: 0)
        }
    }

    private mutating func settle(_ request: Request, now: Date) -> Bool {
        guard pending == request else { return false }
        expire(now: now)
        guard pending != nil else { return false }
        pending = nil
        return true
    }

    private mutating func discard(failure: Failure?) {
        pending = nil
        displayed = nil
        self.failure = failure
    }

    private static func valid(_ page: Page) -> Bool {
        guard (0...9_007_199_254_740_991).contains(page.through), page.events.count <= 20 else { return false }
        var last = 0
        var ids = Set<String>()
        for row in page.events {
            guard row.seq > last, row.seq <= page.through, !row.id.isEmpty, ids.insert(row.id).inserted else { return false }
            last = row.seq
        }
        if let token = page.continuationToken { return !token.isEmpty && !page.events.isEmpty }
        return true
    }

    private static func head(_ page: Page, replacing current: Snapshot?, reload: Bool) -> Snapshot? {
        if let current, page.through < (current.gapThrough ?? current.latestThrough) { return nil }
        let fresh = Snapshot(events: page.events, through: page.through, latestThrough: page.through, gapThrough: nil,
                             older: page.older, olderAnchor: nil, appendedCount: 0)
        guard let current else { return fresh }
        let appended = page.events.filter { $0.seq > current.latestThrough }
        guard let oldest = current.events.first, let tail = current.events.last else {
            return Snapshot(events: page.events, through: page.through, latestThrough: page.through, gapThrough: nil,
                            older: page.older, olderAnchor: nil, appendedCount: !reload && page.older == nil ? appended.count : 0)
        }
        guard let first = page.events.first, page.older != nil || first.seq <= oldest.seq else { return nil }

        // A head may advance, but it cannot change which IDs occupy overlapping sequences.
        // Sparse sequences (withheld ledger rows) are normal; rewrites in overlap aren't.
        let newByID = Dictionary(uniqueKeysWithValues: page.events.map { ($0.id, $0) })
        let newBySeq = Dictionary(uniqueKeysWithValues: page.events.map { ($0.seq, $0.id) })
        var overlap = Set<Int>()
        for row in current.events {
            if let next = newByID[row.id], next.seq != row.seq { return nil }
            if row.seq >= first.seq {
                guard newBySeq[row.seq] == row.id else { return nil }
                overlap.insert(row.seq)
            }
        }
        if page.events.contains(where: { $0.seq >= oldest.seq && $0.seq <= current.latestThrough && !overlap.contains($0.seq) }) { return nil }

        if reload { return fresh }
        // Join at the displayed tail, not the frozen paging watermark. Once
        // detached, keep reading the old window until an explicit reload.
        if current.gapThrough != nil || newByID[tail.id] == nil {
            return Snapshot(events: current.events, through: current.through, latestThrough: current.latestThrough,
                            gapThrough: page.through, older: current.older, olderAnchor: current.olderAnchor, appendedCount: 0)
        }
        let refreshed = current.events.map { newByID[$0.id] ?? $0 }
        return Snapshot(events: refreshed + appended, through: current.through, latestThrough: page.through, gapThrough: nil,
                        older: current.older, olderAnchor: current.olderAnchor, appendedCount: appended.count)
    }
}
