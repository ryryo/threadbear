import Foundation

public enum PhoneGroupHistorySocket: Sendable, Equatable {
    case untracked, disconnected, connected(UInt64)
}

public protocol PhoneGroupHistoryBackend: Sendable {
    var groupHistorySocket: PhoneGroupHistorySocket { get }
    func groupHistoryAuthority(_ locator: PhoneGroupLocator) -> AsyncThrowingStream<PhoneGroupHistoryAuthority, Error>
    func requestGroupHistory(_ request: PhoneGroupHistoryVisit.Pager.Request) async throws -> PhoneGroupHistoryTicket
    func groupHistoryStatus(_ locator: PhoneGroupLocator, ticket: String) -> AsyncThrowingStream<PhoneGroupHistoryState, Error>
    func consumeGroupHistory(_ locator: PhoneGroupLocator, ticket: String) async throws -> PhoneGroupHistoryDelivery
    func cancelGroupHistory(_ locator: PhoneGroupLocator, ticket: String) async throws
}

public extension PhoneGroupHistoryBackend {
    var groupHistorySocket: PhoneGroupHistorySocket { .untracked }

    func groupHistoryAuthority(_ locator: PhoneGroupLocator) -> AsyncThrowingStream<PhoneGroupHistoryAuthority, Error> {
        AsyncThrowingStream { $0.yield(.unavailable); $0.finish() }
    }
    func requestGroupHistory(_ request: PhoneGroupHistoryVisit.Pager.Request) async throws -> PhoneGroupHistoryTicket { throw PhoneGroupHistoryWireError.malformed }
    func groupHistoryStatus(_ locator: PhoneGroupLocator, ticket: String) -> AsyncThrowingStream<PhoneGroupHistoryState, Error> {
        AsyncThrowingStream { $0.finish(throwing: PhoneGroupHistoryWireError.malformed) }
    }
    func consumeGroupHistory(_ locator: PhoneGroupLocator, ticket: String) async throws -> PhoneGroupHistoryDelivery { throw PhoneGroupHistoryWireError.malformed }
    func cancelGroupHistory(_ locator: PhoneGroupLocator, ticket: String) async throws {}
}

enum PhoneGroupHistoryWireError: Error { case malformed }

public enum PhoneGroupHistoryAuthority: Decodable, Sendable {
    case unavailable
    case available(generation: String, expiresAt: Date)

    private enum Keys: String, CodingKey { case state, generation, expiresAt }
    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: Keys.self)
        switch try fields.decode(String.self, forKey: .state) {
        case "unavailable": self = .unavailable
        case "available":
            let generation = try fields.decode(String.self, forKey: .generation)
            let expiresAt = try fields.decode(Double.self, forKey: .expiresAt)
            guard !generation.isEmpty, generation.utf8.count <= 128, expiresAt.isFinite, expiresAt > 0 else { throw PhoneGroupHistoryWireError.malformed }
            self = .available(generation: generation, expiresAt: Date(timeIntervalSince1970: expiresAt / 1_000))
        default: throw PhoneGroupHistoryWireError.malformed
        }
    }
}

public enum PhoneGroupHistoryState: String, Sendable, Decodable {
    case pending, ready, unavailable
    case tryAgain = "try-again"
    case invalidCursor = "invalid-cursor"

    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: HistoryFields.self)
        guard let state = Self(rawValue: try fields.decode(String.self, forKey: .state)) else { throw PhoneGroupHistoryWireError.malformed }
        self = state
    }
}

private enum HistoryFields: String, CodingKey { case state, id, page, older }

public struct PhoneGroupHistoryTicket: Decodable, Sendable {
    public let state: PhoneGroupHistoryState
    public let id: String?

    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: HistoryFields.self)
        state = try PhoneGroupHistoryState(from: decoder)
        id = try fields.decodeIfPresent(String.self, forKey: .id)
        guard state != .ready, state == .pending ? Self.valid(id) : id == nil else { throw PhoneGroupHistoryWireError.malformed }
    }

    static func valid(_ id: String?) -> Bool {
        guard let id, (1...128).contains(id.utf8.count) else { return false }
        return id.utf8.allSatisfy { (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95 }
    }
}

public struct PhoneGroupHistoryEvent: PhoneGroupHistoryRow, Identifiable {
    public let id: String
    public let seq: Int
    public let author: String
    public let text: String
}

public struct PhoneGroupHistoryDelivery: Decodable, Sendable {
    private struct WirePage: Decodable, Sendable {
        struct Info: Decodable, Sendable {
            struct Member: Decodable, Sendable { let id: String; let name: String }
            let id: String
            let members: [Member]
        }
        struct Event: Decodable, Sendable {
            enum Kind: String, Decodable, Sendable { case owner, scheduled, member, stopped }
            let id: String
            let seq: Int
            let at: String
            let kind: Kind
            let text: String?
            let memberId: String?
        }
        let info: Info
        let through: Int
        let events: [Event]
    }

    public let state: PhoneGroupHistoryState
    private let wirePage: WirePage?
    private let older: String?

    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: HistoryFields.self)
        state = try PhoneGroupHistoryState(from: decoder)
        wirePage = try fields.decodeIfPresent(WirePage.self, forKey: .page)
        older = try fields.decodeIfPresent(String.self, forKey: .older)
        guard state == .ready ? wirePage != nil && (older == nil || PhoneGroupHistoryTicket.valid(older)) : wirePage == nil && older == nil else {
            throw PhoneGroupHistoryWireError.malformed
        }
    }

    func page(for locator: PhoneGroupLocator, ticket: String) throws -> PhoneGroupHistoryVisit.Pager.Page {
        // Consume echoes only info.id. The authenticated endpoint binds owner / workspace / epoch to this ticket.
        guard let page = wirePage, page.info.id.utf8.elementsEqual(locator.groupId.utf8),
              (1...12).contains(page.info.members.count), page.events.count <= 20,
              older.map({ $0.utf8.elementsEqual(ticket.utf8) }) ?? true else { throw PhoneGroupHistoryWireError.malformed }
        var members: [String: String] = [:]
        for member in page.info.members {
            guard UUID(uuidString: member.id) != nil, member.name.utf16.count <= 120,
                  members.updateValue(member.name, forKey: member.id) == nil else { throw PhoneGroupHistoryWireError.malformed }
        }
        let rows = try page.events.map { row in
            guard UUID(uuidString: row.id) != nil, row.at.utf16.count <= 40, row.at.hasSuffix("Z"),
                  (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(row.at)) != nil ||
                  (try? Date.ISO8601FormatStyle().parse(row.at)) != nil else { throw PhoneGroupHistoryWireError.malformed }
            let author: String
            let text: String
            switch row.kind {
            case .owner, .scheduled:
                guard row.memberId == nil, let body = row.text else { throw PhoneGroupHistoryWireError.malformed }
                author = row.kind == .owner ? "You" : "Scheduled"
                text = body
            case .member:
                guard let id = row.memberId, let name = members[id], let body = row.text else { throw PhoneGroupHistoryWireError.malformed }
                author = name
                text = body
            case .stopped:
                guard row.text == nil, row.memberId == nil else { throw PhoneGroupHistoryWireError.malformed }
                author = ""
                text = "Stopped"
            }
            guard text.utf16.count <= 2_000 else { throw PhoneGroupHistoryWireError.malformed }
            return PhoneGroupHistoryEvent(id: row.id, seq: row.seq, author: author, text: text)
        }
        return .init(locator: locator, through: page.through, events: rows, continuationToken: older)
    }
}
