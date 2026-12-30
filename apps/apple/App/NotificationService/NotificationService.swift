import Foundation
import UserNotifications

/// Optional media never delays the system's text fallback beyond the extension deadline.
final class NotificationService: UNNotificationServiceExtension, @unchecked Sendable {
    private let lock = NSLock()
    private var handler: ((UNNotificationContent) -> Void)?
    private var content: UNMutableNotificationContent?
    private var work: Task<Void, Never>?

    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
    ) {
        guard let mutable = request.content.mutableCopy() as? UNMutableNotificationContent else {
            contentHandler(request.content)
            return
        }
        guard let value = request.content.userInfo["imageUrl"] as? String,
            let url = URL(string: value), url.scheme == "https", url.user == nil, url.password == nil
        else { contentHandler(mutable); return }
        lock.lock()
        handler = contentHandler
        content = mutable
        work = Task { [weak self] in
            do {
                var request = URLRequest(url: url)
                request.timeoutInterval = 10
                let (bytes, response) = try await URLSession.shared.bytes(for: request)
                guard let response = response as? HTTPURLResponse, response.statusCode == 200,
                    response.mimeType?.hasPrefix("image/") == true,
                    response.expectedContentLength <= 5_000_000
                else { self?.finish(); return }
                var data = Data()
                for try await byte in bytes {
                    if Task.isCancelled || data.count >= 5_000_000 { self?.finish(); return }
                    data.append(byte)
                }
                let file = FileManager.default.temporaryDirectory
                    .appendingPathComponent(UUID().uuidString).appendingPathExtension("jpg")
                var handedOff = false
                defer {
                    if !handedOff { try? FileManager.default.removeItem(at: file) }
                }
                try Task.checkCancellation()
                try data.write(to: file)
                let attachment = try UNNotificationAttachment(identifier: "cover", url: file)
                handedOff = self?.finish(attachment: attachment) ?? false
            } catch { self?.finish() }
        }
        lock.unlock()
    }

    override func serviceExtensionTimeWillExpire() {
        finish(cancelWork: true)
    }

    @discardableResult
    private func finish(attachment: UNNotificationAttachment? = nil, cancelWork: Bool = false) -> Bool {
        lock.lock()
        let callback = handler
        let result = content
        let task = work
        handler = nil
        content = nil
        work = nil
        lock.unlock()

        if cancelWork { task?.cancel() }
        guard let callback, let result else { return false }
        if let attachment { result.attachments = [attachment] }
        callback(result)
        return true
    }
}
