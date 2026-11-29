import Foundation
import Observation

/// One conversation visit. Never copy this state into inventory, a draft, or a disk cache.
@MainActor @Observable public final class PhoneGroupHistoryVisit {
    public typealias Pager = PhoneGroupHistoryPager<PhoneGroupHistoryEvent>
    public enum Presentation { case checking, compact, closed, rich(Pager.Snapshot?) }
    public enum Action: Equatable { case earlier, loading, retry, reload }
    public enum LatestAction: Equatable { case available, busy, loading, retry }

    private enum Probe { case checking, absent, failed, rich }
    private let pairingId = UUID().uuidString // Visit-local, never the pairing token.
    private var hasObservedRich = false
    private var retired: Set<Data> = []
    private var probe: Probe = .checking
    private var scope: UUID?
    @ObservationIgnored private var followId: UUID?
    private var lease: Pager.Selection?
    private var reloadedTimeline: UUID?
    private var pager = Pager()
    private var retry: Pager.Load = .head
    private var signal: [String] = []
    private var requestedSignal: [String]?
    @ObservationIgnored private var expiryTask: Task<Void, Never>?
    @ObservationIgnored private var attempt: Attempt?
    @ObservationIgnored private var context: Context?
    private let readTimeout: Duration

    private struct Context {
        let scope: UUID
        let locator: PhoneGroupLocator
        let backend: any PhoneGroupHistoryBackend
        let isCurrent: @MainActor () -> Bool
        let unauthorized: @MainActor (Error) -> Void
    }

    @MainActor private final class Attempt {
        let request: Pager.Request
        let backend: any PhoneGroupHistoryBackend
        var task: Task<Void, Never>?
        var timer: Task<Void, Never>?
        private var ticket: String?
        private var ended = false

        init(_ request: Pager.Request, backend: any PhoneGroupHistoryBackend) {
            self.request = request
            self.backend = backend
        }

        func issued(_ id: String) {
            // The enqueue may finish after a route or socket change. Still cancel its ticket.
            if ended { cancelTicket(id) }
            else { ticket = id }
        }

        func end(consumed: Bool = false) {
            guard !ended else { return }
            ended = true
            task?.cancel()
            timer?.cancel()
            task = nil
            timer = nil
            if let ticket, !consumed { cancelTicket(ticket) }
            ticket = nil
        }

        private func cancelTicket(_ id: String) {
            let backend = backend
            let locator = request.selection.locator
            // Cleanup is not a child of a cancelled read and must not touch UI state.
            Task.detached { try? await backend.cancelGroupHistory(locator, ticket: id) }
        }
    }

    public init(readTimeout: Duration = .seconds(15)) { self.readTimeout = readTimeout }

    public func presentation(scope: UUID?, now: Date = .now) -> Presentation {
        guard let scope else { return .closed }
        guard scope == self.scope else { return hasObservedRich ? .closed : .checking }
        guard context?.isCurrent() == true else { return .closed }
        switch probe {
        case .checking: return hasObservedRich ? .closed : .checking
        case .absent: return hasObservedRich ? .closed : .compact
        case .failed: return .closed
        case .rich:
            guard let lease, now < lease.expiresAt else { return .closed }
            return .rich(pager.snapshot(for: lease, now: now))
        }
    }

    public func timelineId(scope: UUID) -> UUID? {
        scope == self.scope ? (reloadedTimeline ?? lease?.generation) : nil
    }

    public func action(scope: UUID, now: Date = .now) -> Action? {
        guard case let .rich(snapshot) = presentation(scope: scope, now: now) else { return nil }
        if let pending = pager.pending {
            if pending.kind == .head(reload: true), snapshot?.gapThrough != nil, snapshot?.older == nil { return nil }
            return .loading
        }
        if pager.failure == .invalidCursor { return .reload }
        if pager.failure == .network {
            // The separate Latest control owns its error and retry. The reader
            // can still continue earlier from the unchanged cursor.
            if snapshot?.gapThrough != nil, case .reload = retry { return snapshot?.older == nil ? nil : .earlier }
            return .retry
        }
        return snapshot?.older == nil ? nil : .earlier
    }

    public func earlier(scope: UUID) {
        switch action(scope: scope) {
        case .earlier: load(.older)
        case .reload: load(.reload)
        case .retry: load(retry)
        case .loading, nil: break
        }
    }

    public func latestAction(scope: UUID, now: Date = .now) -> LatestAction? {
        guard case let .rich(snapshot) = presentation(scope: scope, now: now), snapshot?.gapThrough != nil else { return nil }
        if let pending = pager.pending {
            return pending.kind == .head(reload: true) ? .loading : .busy
        }
        if pager.failure == .network, case .reload = retry { return .retry }
        return .available
    }

    public func latest(scope: UUID) {
        guard let action = latestAction(scope: scope), action == .available || action == .retry else { return }
        load(.reload)
    }

    // Regular preview IDs are a head-refresh signal and post receipts are still reconciled
    // by the regular route. The compact message bodies never enter the rich pager.
    public func refresh(scope: UUID, eventIds: [String]) {
        guard scope == self.scope else { return }
        signal = eventIds
        flush()
    }

    public func suspend() {
        scope = nil
        followId = nil
        context = nil
        clear(retire: false)
        probe = .checking
    }

    public func follow(scope: UUID, supportsHistory: Bool, locator: PhoneGroupLocator,
                       backend: any PhoneGroupHistoryBackend, eventIds: [String],
                       isCurrent: @escaping @MainActor () -> Bool, unauthorized: @escaping @MainActor (Error) -> Void) async {
        guard !Task.isCancelled, isCurrent() else { return }
        suspend()
        self.scope = scope
        let followId = UUID()
        self.followId = followId
        context = Context(scope: scope, locator: locator, backend: backend, isCurrent: isCurrent, unauthorized: unauthorized)
        signal = eventIds
        // A compact-only backend is not a history endpoint probe. Once this visit has
        // seen rich authority, `.absent` closes history rather than downgrading its bodies.
        guard supportsHistory else {
            probe = .absent
            return
        }
        do {
            for try await value in backend.groupHistoryAuthority(locator) {
                guard !Task.isCancelled, self.followId == followId, isCurrent() else { break }
                observe(value, for: scope, locator: locator)
            }
            // A backend may end an explicit unsupported response rather than keeping it live.
            if self.followId == followId, probe != .absent { clear(retire: !Task.isCancelled); probe = .failed }
        } catch {
            if !Task.isCancelled, self.followId == followId, isCurrent() {
                clear(retire: true)
                probe = Self.missingAuthority(error) ? .absent : .failed
                if case TransportError.unauthorized = error { unauthorized(error) }
            }
        }
        if self.followId == followId, Task.isCancelled || !isCurrent() { suspend() }
    }

    private static func missingAuthority(_ error: Error) -> Bool {
        switch error {
        case let TransportError.server(message):
            return message.contains("Could not find public function for 'pairedGroupHistory:authority'")
        default: return false
        }
    }

    private func observe(_ value: PhoneGroupHistoryAuthority, for scope: UUID, locator: PhoneGroupLocator) {
        switch value {
        case .unavailable:
            clear(retire: true)
            probe = .absent
        case let .available(generation, date):
            hasObservedRich = true // Even an expired cached grant cannot unlock compact history.
            guard date.timeIntervalSince1970.isFinite, date > .now else {
                retired.insert(Data(generation.utf8))
                clear(retire: true)
                probe = .failed
                return
            }
            guard !retired.contains(Data(generation.utf8)) else { return }
            let sameGeneration = lease.map { $0.authorityGeneration.utf8.elementsEqual(generation.utf8) } ?? false
            if let current = lease, sameGeneration, current.expiresAt <= .now {
                clear(retire: true) // Renewal arrived after expiry, before the timer ran.
                probe = .failed
                return
            }
            let now = Date.now
            if !sameGeneration { clear(retire: true) }
            let next = Pager.Selection(locator: locator, pairingId: pairingId, generation: lease?.generation ?? UUID(),
                                       authorityGeneration: generation, expiresAt: date)
            if lease == next { return }
            if lease == nil { pager.select(next, now: now) }
            else { pager.renew(next, now: now) }
            lease = next
            probe = .rich
            expiryTask?.cancel()
            expiryTask = Task { [weak self] in
                while !Task.isCancelled, let remaining = self?.remaining(scope: scope, selection: next) {
                    if remaining <= 0 { self?.lost(); return }
                    do { try await Task.sleep(for: .seconds(min(remaining, 86_400))) } catch { return }
                }
            }
            flush()
        }
    }

    private func remaining(scope: UUID, selection: Pager.Selection) -> TimeInterval? {
        guard self.scope == scope, lease == selection else { return nil }
        return selection.expiresAt.timeIntervalSinceNow
    }

    private func clear(retire: Bool) {
        if retire, let lease { retired.insert(Data(lease.authorityGeneration.utf8)) }
        lease = nil
        reloadedTimeline = nil
        expiryTask?.cancel()
        expiryTask = nil
        attempt?.end()
        attempt = nil
        pager.select(nil, now: .now)
        requestedSignal = nil
    }

    private func lost() { clear(retire: true); probe = .failed }

    private func flush() {
        if pager.failure == nil, requestedSignal != signal { load(.head) }
    }

    private func load(_ kind: Pager.Load) {
        guard let context, context.scope == scope, context.isCurrent(), let lease, attempt == nil,
              let request = pager.begin(kind, for: lease, requestId: UUID(), now: .now) else { return }
        let job = Attempt(request, backend: context.backend)
        attempt = job // Acquire before any suspension or observable completion.
        retry = kind
        if case .head = request.kind { requestedSignal = signal }
        job.timer = Task { [weak self, weak job] in
            guard let timeout = self?.readTimeout else { return }
            do { try await Task.sleep(for: timeout) } catch { return }
            if let job { self?.fail(.network, job: job, context: context) }
        }
        job.task = Task { [weak self, weak job] in
            guard let self, let job else { return }
            await run(job, context: context)
        }
    }

    private func current(_ job: Attempt, _ context: Context) -> Bool {
        !Task.isCancelled && attempt === job && scope == context.scope && context.isCurrent() &&
            lease?.generation == job.request.selection.generation && (lease?.expiresAt ?? .distantPast) > .now
    }

    private func fail(_ failure: Pager.Failure, job: Attempt, context: Context) {
        guard current(job, context) else { return }
        if failure == .accessLost || failure == .malformed { lost(); return }
        pager.fail(failure, for: job.request, now: .now)
        attempt = nil
        job.end()
    }

    private func fail(_ result: PhoneGroupHistoryState, job: Attempt, context: Context) {
        let failure: Pager.Failure
        switch result {
        case .unavailable:
            // A missing/expired ticket is indistinguishable from revocation here. Close
            // immediately, but let a later positive authority observation start a new read.
            // No compact history or stale ticket can supply a replacement.
            guard current(job, context) else { return }
            clear(retire: false)
            probe = .failed
            return
        case .invalidCursor: failure = .invalidCursor
        case .tryAgain, .pending: failure = .network
        case .ready: failure = .malformed
        }
        fail(failure, job: job, context: context)
    }

    private func run(_ job: Attempt, context: Context) async {
        guard current(job, context) else { return }
        do {
            let queued = try await context.backend.requestGroupHistory(job.request)
            if let id = queued.id { job.issued(id) }
            guard current(job, context) else { job.end(); return }
            guard queued.state == .pending, let id = queued.id else { fail(queued.state, job: job, context: context); return }
            // Return from the readiness iterator before consuming. Our own consume can make
            // the status unavailable before its mutation reply is delivered.
            let status = try await waitForTicket(id, context: context)
            guard current(job, context) else { job.end(); return }
            guard status == .ready else { fail(status, job: job, context: context); return }
            let delivery = try await context.backend.consumeGroupHistory(context.locator, ticket: id)
            guard current(job, context) else { job.end(); return }
            guard delivery.state == .ready else { fail(delivery.state, job: job, context: context); return }
            let page = try delivery.page(for: context.locator, ticket: id)
            pager.receive(page, for: job.request, now: .now)
            attempt = nil
            job.end(consumed: true)
            if pager.failure == .malformed || pager.failure == .accessLost { lost() }
            else {
                // Only a successful explicit reload starts the view at the new bottom.
                if case .head(reload: true) = job.request.kind { reloadedTimeline = job.request.requestId }
                flush()
            }
        } catch {
            guard current(job, context) else { job.end(); return }
            if case TransportError.unauthorized = error {
                lost()
                context.unauthorized(error)
            } else if case TransportError.network = error { fail(.network, job: job, context: context) }
            else { fail(.malformed, job: job, context: context) }
        }
    }

    private func waitForTicket(_ id: String, context: Context) async throws -> PhoneGroupHistoryState {
        for try await status in context.backend.groupHistoryStatus(context.locator, ticket: id) {
            try Task.checkCancellation()
            if status != .pending { return status }
        }
        return .pending
    }
}
