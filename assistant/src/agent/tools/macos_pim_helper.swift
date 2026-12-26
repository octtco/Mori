import Foundation
import EventKit

// Native macOS EventKit helper for Alcor (Calendar + Agent Inbox Reminders).
// Compiled on-demand into ~/Library/Application Support/Alcor/AlcorPimHelper.app
// with LSUIElement=true and NSCalendarsFullAccessUsageDescription / NSRemindersFullAccessUsageDescription.

struct HelperResponse<T: Encodable>: Encodable {
    let ok: Bool
    let data: T?
    let error: String?
    let errorCode: String?
    let authStatus: String?
}

struct EmptyPayload: Encodable {}

struct StatusPayload: Encodable {
    let eventStatus: String
    let reminderStatus: String
}

struct CalendarEventDTO: Encodable {
    let id: String
    let calendarName: String
    let title: String
    let startIso: String
    let endIso: String
    let isAllDay: Bool
    let notes: String
}

struct ReminderDTO: Encodable {
    let id: String
    let listName: String
    let title: String
    let dueIso: String?
    let notes: String
    let completed: Bool
    let agentTag: String?
}

struct UpsertReminderResultDTO: Encodable {
    let item: ReminderDTO
    let deduplicated: Bool
}

struct CompleteReminderResultDTO: Encodable {
    let updated: Bool
}

struct CreateEventInput: Decodable {
    let calendarName: String?
    let title: String
    let startIso: String
    let endIso: String
    let isAllDay: Bool?
    let notes: String?
}

struct UpsertReminderInput: Decodable {
    let title: String
    let dueIso: String?
    let notes: String?
    let body: String
    let tag: String
}

func statusName(_ status: EKAuthorizationStatus) -> String {
    switch status {
    case .notDetermined: return "not_determined"
    case .restricted: return "restricted"
    case .denied: return "denied"
    case .fullAccess: return "full_access"
    case .writeOnly: return "write_only"
    @unknown default: return "unknown(\(status.rawValue))"
    }
}

let isoParserFractional: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f
}()

let isoParserPlain: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime]
    return f
}()

let localIsoOutputFormatter: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.timeZone = TimeZone.current
    f.formatOptions = [.withInternetDateTime]
    return f
}()

let localDateFormatters: [DateFormatter] = {
    let formats = [
        "yyyy-MM-dd'T'HH:mm:ss.SSS",
        "yyyy-MM-dd'T'HH:mm:ss",
        "yyyy-MM-dd'T'HH:mm",
        "yyyy-MM-dd HH:mm:ss.SSS",
        "yyyy-MM-dd HH:mm:ss",
        "yyyy-MM-dd HH:mm",
        "yyyy-MM-dd",
    ]
    return formats.map { fmt in
        let df = DateFormatter()
        df.locale = Locale(identifier: "en_US_POSIX")
        df.timeZone = TimeZone.current
        df.dateFormat = fmt
        return df
    }
}()

func formatIso(_ date: Date) -> String {
    localIsoOutputFormatter.string(from: date)
}

func parseIso(_ raw: String) -> Date? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if let d = isoParserFractional.date(from: trimmed) ?? isoParserPlain.date(from: trimmed) {
        return d
    }
    for df in localDateFormatters {
        if let d = df.date(from: trimmed) {
            return d
        }
    }
    return nil
}

func extractAgentTag(_ text: String) -> String? {
    guard let range = text.range(of: #"\[PA-KEY:[^\]]+\]"#, options: .regularExpression) else { return nil }
    return String(text[range])
}

func argValue(_ flag: String, in args: [String]) -> String? {
    guard let idx = args.firstIndex(of: flag), idx + 1 < args.count else { return nil }
    return args[idx + 1]
}

func emit<T: Encodable>(_ response: HelperResponse<T>, outPath: String?) -> Never {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes]
    let payload: Data
    do {
        payload = try encoder.encode(response)
    } catch {
        let fallback = "{\"ok\":false,\"error\":\"Failed to encode helper JSON\",\"errorCode\":\"encode_error\"}"
        payload = Data(fallback.utf8)
    }
    if let outPath {
        let url = URL(fileURLWithPath: outPath)
        try? payload.write(to: url, options: .atomic)
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: outPath)
    } else if let str = String(data: payload, encoding: .utf8) {
        print(str)
    }
    exit(0)
}

func fail(_ message: String, code: String, authStatus: String? = nil, outPath: String?) -> Never {
    emit(HelperResponse<EmptyPayload>(ok: false, data: nil, error: message, errorCode: code, authStatus: authStatus), outPath: outPath)
}

func ensureEventFullAccess(store: EKEventStore, outPath: String?) {
    let current = EKEventStore.authorizationStatus(for: .event)
    if current == .fullAccess { return }
    if current == .notDetermined {
        let sem = DispatchSemaphore(value: 0)
        var granted = false
        var reqErr: Error?
        store.requestFullAccessToEvents { ok, err in
            granted = ok
            reqErr = err
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + 25)
        if granted || EKEventStore.authorizationStatus(for: .event) == .fullAccess {
            return
        }
        let after = statusName(EKEventStore.authorizationStatus(for: .event))
        let detail = reqErr.map { " (\($0.localizedDescription))" } ?? ""
        fail(
            "macOS 日历完全访问权限未授予（当前状态：\(after)）\(detail)。请在「系统设置 → 隐私与安全性 → 日历」中允许「Alcor 日历助手」完全访问。",
            code: "permission_denied",
            authStatus: after,
            outPath: outPath
        )
    }
    let name = statusName(current)
    fail(
        "macOS 日历完全访问权限未授予（当前状态：\(name)）。请在「系统设置 → 隐私与安全性 → 日历」中将「Alcor 日历助手」设为「完全访问」。",
        code: "permission_denied",
        authStatus: name,
        outPath: outPath
    )
}

func ensureReminderFullAccess(store: EKEventStore, outPath: String?) {
    let current = EKEventStore.authorizationStatus(for: .reminder)
    if current == .fullAccess { return }
    if current == .notDetermined {
        let sem = DispatchSemaphore(value: 0)
        var granted = false
        var reqErr: Error?
        store.requestFullAccessToReminders { ok, err in
            granted = ok
            reqErr = err
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + 25)
        if granted || EKEventStore.authorizationStatus(for: .reminder) == .fullAccess {
            return
        }
        let after = statusName(EKEventStore.authorizationStatus(for: .reminder))
        let detail = reqErr.map { " (\($0.localizedDescription))" } ?? ""
        fail(
            "macOS 提醒事项完全访问权限未授予（当前状态：\(after)）\(detail)。请在「系统设置 → 隐私与安全性 → 提醒事项」中允许「Alcor 日历助手」。",
            code: "permission_denied",
            authStatus: after,
            outPath: outPath
        )
    }
    let name = statusName(current)
    fail(
        "macOS 提醒事项完全访问权限未授予（当前状态：\(name)）。请在「系统设置 → 隐私与安全性 → 提醒事项」中允许「Alcor 日历助手」。",
        code: "permission_denied",
        authStatus: name,
        outPath: outPath
    )
}

func fetchIncompleteReminders(store: EKEventStore, calendar: EKCalendar, outPath: String?) -> [EKReminder] {
    let pred = store.predicateForIncompleteReminders(withDueDateStarting: nil, ending: nil, calendars: [calendar])
    let sem = DispatchSemaphore(value: 0)
    var fetched: [EKReminder] = []
    store.fetchReminders(matching: pred) { items in
        fetched = items ?? []
        sem.signal()
    }
    if sem.wait(timeout: .now() + 12) == .timedOut {
        fail("Timed out fetching macOS reminders from '\(calendar.title)'.", code: "reminders_timeout", outPath: outPath)
    }
    return fetched
}

func reminderToDTO(_ rem: EKReminder, listName: String) -> ReminderDTO {
    let body = rem.notes ?? ""
    var dueIso: String? = nil
    if let comps = rem.dueDateComponents, let dt = Calendar.current.date(from: comps) {
        dueIso = formatIso(dt)
    }
    return ReminderDTO(
        id: rem.calendarItemIdentifier,
        listName: listName,
        title: rem.title ?? "",
        dueIso: dueIso,
        notes: body,
        completed: rem.isCompleted,
        agentTag: extractAgentTag(body)
    )
}

func readInputJSON<T: Decodable>(_ type: T.Type, path: String?, outPath: String?) -> T {
    guard let path, let data = FileManager.default.contents(atPath: path) else {
        fail("Missing or unreadable --input JSON file.", code: "invalid_input", outPath: outPath)
    }
    do {
        return try JSONDecoder().decode(T.self, from: data)
    } catch {
        fail("Invalid JSON payload: \(error.localizedDescription)", code: "invalid_input", outPath: outPath)
    }
}

let args = CommandLine.arguments
let cmd = argValue("--cmd", in: args) ?? "status"
let outPath = argValue("--out", in: args)
let inputPath = argValue("--input", in: args)
if let pidPath = argValue("--pid-file", in: args), !pidPath.isEmpty {
    try? "\(ProcessInfo.processInfo.processIdentifier)\n".write(toFile: pidPath, atomically: true, encoding: .utf8)
}
let store = EKEventStore()

switch cmd {
case "status":
    let ev = statusName(EKEventStore.authorizationStatus(for: .event))
    let rem = statusName(EKEventStore.authorizationStatus(for: .reminder))
    emit(HelperResponse(ok: true, data: StatusPayload(eventStatus: ev, reminderStatus: rem), error: nil, errorCode: nil, authStatus: nil), outPath: outPath)

case "list_events":
    ensureEventFullAccess(store: store, outPath: outPath)
    let rawDays = Int(argValue("--days", in: args) ?? "7") ?? 7
    let days = min(max(1, rawDays), 30)
    let now = Date()
    let end = now.addingTimeInterval(TimeInterval(days) * 86400.0)
    let pred = store.predicateForEvents(withStart: now, end: end, calendars: nil)
    let events = store.events(matching: pred)
        .sorted { ($0.startDate ?? .distantPast) < ($1.startDate ?? .distantPast) }
        .prefix(60)
        .map { ev in
            let notes = (ev.notes ?? "").prefix(300)
            let startDate = ev.startDate ?? now
            let endDate = ev.endDate ?? startDate
            return CalendarEventDTO(
                id: ev.eventIdentifier ?? ev.calendarItemIdentifier,
                calendarName: ev.calendar?.title ?? "",
                title: ev.title ?? "",
                startIso: formatIso(startDate),
                endIso: formatIso(endDate),
                isAllDay: ev.isAllDay,
                notes: String(notes)
            )
        }
    emit(HelperResponse(ok: true, data: Array(events), error: nil, errorCode: nil, authStatus: "full_access"), outPath: outPath)

case "create_event":
    ensureEventFullAccess(store: store, outPath: outPath)
    let input = readInputJSON(CreateEventInput.self, path: inputPath, outPath: outPath)
    guard let startDate = parseIso(input.startIso), let endDate = parseIso(input.endIso) else {
        fail("Invalid startIso or endIso timestamp.", code: "invalid_input", outPath: outPath)
    }
    let writableCalendars = store.calendars(for: .event).filter { $0.allowsContentModifications }
    let requestedName = (input.calendarName ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let useDefault = requestedName.isEmpty || requestedName.lowercased() == "default" || requestedName == "默认"
    let targetCal: EKCalendar?
    if useDefault {
        targetCal = store.defaultCalendarForNewEvents ?? writableCalendars.first
    } else {
        let matches = writableCalendars.filter { $0.title == requestedName }
        if matches.count > 1 { fail("Ambiguous calendar name.", code: "ambiguous_calendar", outPath: outPath) }
        targetCal = matches.first
        if targetCal == nil {
            let names = writableCalendars.map { $0.title }.sorted().joined(separator: ", ")
            fail(
                "Calendar '\(requestedName)' not found among writable macOS calendars. Available calendars: \(names.isEmpty ? "(none)" : names)",
                code: "calendar_not_found",
                outPath: outPath
            )
        }
    }
    guard let calendar = targetCal else {
        fail("No writable macOS calendar available.", code: "no_calendar", outPath: outPath)
    }
    let ev = EKEvent(eventStore: store)
    ev.calendar = calendar
    ev.title = input.title
    ev.startDate = startDate
    ev.endDate = endDate
    ev.isAllDay = input.isAllDay ?? false
    ev.notes = input.notes ?? ""
    do {
        try store.save(ev, span: .thisEvent, commit: true)
    } catch {
        fail("Failed to save calendar event: \(error.localizedDescription)", code: "save_failed", outPath: outPath)
    }
    let dto = CalendarEventDTO(
        id: ev.eventIdentifier ?? ev.calendarItemIdentifier,
        calendarName: calendar.title,
        title: input.title,
        startIso: formatIso(ev.startDate ?? startDate),
        endIso: formatIso(ev.endDate ?? endDate),
        isAllDay: ev.isAllDay,
        notes: input.notes ?? ""
    )
    emit(HelperResponse(ok: true, data: dto, error: nil, errorCode: nil, authStatus: "full_access"), outPath: outPath)

case "list_reminders":
    ensureReminderFullAccess(store: store, outPath: outPath)
    let listName = argValue("--list", in: args) ?? "Agent Inbox"
    let matches = store.calendars(for: .reminder).filter { $0.title == listName }
    if matches.count > 1 { fail("Ambiguous reminder list.", code: "ambiguous_list", outPath: outPath) }
    guard let targetCal = matches.first else {
        emit(HelperResponse(ok: true, data: [ReminderDTO](), error: nil, errorCode: nil, authStatus: "full_access"), outPath: outPath)
    }
    let items = fetchIncompleteReminders(store: store, calendar: targetCal, outPath: outPath)
        .prefix(100)
        .map { reminderToDTO($0, listName: listName) }
    emit(HelperResponse(ok: true, data: Array(items), error: nil, errorCode: nil, authStatus: "full_access"), outPath: outPath)

case "upsert_reminder":
    ensureReminderFullAccess(store: store, outPath: outPath)
    let listName = argValue("--list", in: args) ?? "Agent Inbox"
    let matches = store.calendars(for: .reminder).filter { $0.title == listName }
    if matches.count > 1 { fail("Ambiguous reminder list.", code: "ambiguous_list", outPath: outPath) }
    let input = readInputJSON(UpsertReminderInput.self, path: inputPath, outPath: outPath)
    var targetCal = matches.first
    if targetCal == nil {
        let newCal = EKCalendar(for: .reminder, eventStore: store)
        newCal.title = listName
        guard let source = store.defaultCalendarForNewReminders()?.source
            ?? store.sources.first(where: { $0.sourceType == .calDAV || $0.sourceType == .local })
            ?? store.sources.first
        else {
            fail("No writable macOS reminder source available.", code: "no_reminder_source", outPath: outPath)
        }
        newCal.source = source
        do {
            try store.saveCalendar(newCal, commit: true)
            targetCal = newCal
        } catch {
            fail("Failed to create reminder list '\(listName)': \(error.localizedDescription)", code: "save_failed", outPath: outPath)
        }
    }
    let cal = targetCal!
    let existing = fetchIncompleteReminders(store: store, calendar: cal, outPath: outPath).map { reminderToDTO($0, listName: listName) }
    let normTitle = input.title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if let dup = existing.first(where: { $0.agentTag == input.tag || $0.title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == normTitle }) {
        emit(HelperResponse(ok: true, data: UpsertReminderResultDTO(item: dup, deduplicated: true), error: nil, errorCode: nil, authStatus: "full_access"), outPath: outPath)
    }
    let rem = EKReminder(eventStore: store)
    rem.calendar = cal
    rem.title = input.title
    rem.notes = input.body
    if let dueRaw = input.dueIso, let dueDate = parseIso(dueRaw) {
        rem.dueDateComponents = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute, .second], from: dueDate)
    }
    do {
        try store.save(rem, commit: true)
    } catch {
        fail("Failed to save reminder: \(error.localizedDescription)", code: "save_failed", outPath: outPath)
    }
    let dto = ReminderDTO(
        id: rem.calendarItemIdentifier,
        listName: listName,
        title: input.title,
        dueIso: input.dueIso,
        notes: input.body,
        completed: false,
        agentTag: input.tag
    )
    emit(HelperResponse(ok: true, data: UpsertReminderResultDTO(item: dto, deduplicated: false), error: nil, errorCode: nil, authStatus: "full_access"), outPath: outPath)

case "complete_reminder":
    ensureReminderFullAccess(store: store, outPath: outPath)
    let listName = argValue("--list", in: args) ?? "Agent Inbox"
    let matches = store.calendars(for: .reminder).filter { $0.title == listName }
    if matches.count > 1 { fail("Ambiguous reminder list.", code: "ambiguous_list", outPath: outPath) }
    guard let tag = argValue("--tag", in: args), !tag.isEmpty else {
        fail("Missing --tag argument.", code: "invalid_input", outPath: outPath)
    }
    guard let targetCal = matches.first else {
        emit(HelperResponse(ok: true, data: CompleteReminderResultDTO(updated: false), error: nil, errorCode: nil, authStatus: "full_access"), outPath: outPath)
    }
    let items = fetchIncompleteReminders(store: store, calendar: targetCal, outPath: outPath)
    if let match = items.first(where: { ($0.notes ?? "").contains(tag) }) {
        match.isCompleted = true
        do {
            try store.save(match, commit: true)
            emit(HelperResponse(ok: true, data: CompleteReminderResultDTO(updated: true), error: nil, errorCode: nil, authStatus: "full_access"), outPath: outPath)
        } catch {
            fail("Failed to complete reminder: \(error.localizedDescription)", code: "save_failed", outPath: outPath)
        }
    }
    emit(HelperResponse(ok: true, data: CompleteReminderResultDTO(updated: false), error: nil, errorCode: nil, authStatus: "full_access"), outPath: outPath)

default:
    fail("Unknown command: \(cmd)", code: "unknown_command", outPath: outPath)
}
