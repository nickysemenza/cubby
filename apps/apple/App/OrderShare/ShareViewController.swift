import PDFKit
import UIKit
import UniformTypeIdentifiers
import Vision

final class ShareViewController: UIViewController {
    private let label = UILabel()
    private let save = UIButton(type: .system)
    private var draft: SharedOrder?

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        label.font = .preferredFont(forTextStyle: .body)
        label.adjustsFontForContentSizeCategory = true
        label.numberOfLines = 0
        label.text = "Reading the shared order on this device…"
        save.configuration = .filled()
        save.setTitle("Save for review", for: .normal)
        save.addTarget(self, action: #selector(saveDraft), for: .touchUpInside)
        save.isHidden = true
        let close = UIButton(type: .system)
        close.setTitle("Close", for: .normal)
        close.addTarget(self, action: #selector(done), for: .touchUpInside)
        let stack = UIStackView(arrangedSubviews: [label, save, close])
        stack.axis = .vertical
        stack.spacing = 16
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor),
            stack.centerYAnchor.constraint(equalTo: view.safeAreaLayoutGuide.centerYAnchor),
        ])
        let items = extensionContext?.inputItems.compactMap { $0 as? NSExtensionItem } ?? []
        let providers = items.flatMap { $0.attachments ?? [] }
        guard providers.count == 1, let source = providers.first else { unsupported(); return }
        if source.hasItemConformingToTypeIdentifier(UTType.propertyList.identifier) {
            source.loadDataRepresentation(forTypeIdentifier: UTType.propertyList.identifier) {
                [weak self] bytes, _ in
                let item = bytes.flatMap {
                    try? PropertyListSerialization.propertyList(from: $0, format: nil)
                }
                let results =
                    (item as? NSDictionary)?[NSExtensionJavaScriptPreprocessingResultsKey] as? NSDictionary
                let capture = results?["cubbyRetailerIntake"] as? NSDictionary
                let data = (capture?["order"] as? NSDictionary).flatMap {
                    try? JSONSerialization.data(withJSONObject: $0)
                }
                Task { @MainActor in
                    self?.show(data.flatMap { try? JSONDecoder().decode(SharedOrder.Order.self, from: $0) })
                }
            }
        } else if let type = [UTType.pdf, .image].first(where: {
            source.hasItemConformingToTypeIdentifier($0.identifier)
        }) {
            source.loadDataRepresentation(forTypeIdentifier: type.identifier) { [weak self] data, _ in
                let text = data.flatMap { Self.readDocument($0, pdf: type == .pdf) }
                Task { @MainActor in self?.show(text.flatMap { try? OrderDocument.parse($0) }) }
            }
        } else {
            unsupported()
        }
    }

    nonisolated private static func readDocument(_ data: Data, pdf: Bool) -> String? {
        guard data.count <= 12 * 1024 * 1024 else { return nil }
        if pdf {
            guard let document = PDFDocument(data: data), document.pageCount <= 8 else { return nil }
            return document.string
        }
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        do {
            try VNImageRequestHandler(data: data).perform([request])
            return request.results?.compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
        } catch { return nil }
    }

    private func unsupported() {
        label.text =
            "No complete order found. Share an Amazon order details page from Safari, or a PDF or photo with the order number, items and total. A link alone can’t provide these details."
    }

    private func show(_ order: SharedOrder.Order?) {
        guard let order, order.retailer == "amazon", order.currency == "USD",
            !order.lines.isEmpty, order.lines.count <= 200,
            order.orderId.wholeMatch(of: /[0-9]{3}-[0-9]{7}-[0-9]{7}/) != nil
        else { unsupported(); return }
        draft = SharedOrder(id: UUID(), created: Date(), order: order)
        label.text =
            "Amazon order \(order.orderId) · \(order.lines.count) items\n\nSave the order details on this device for up to 24 hours. Open Cubby to review and submit."
        save.isHidden = false
    }

    @objc private func saveDraft() {
        guard let draft else { return }
        do {
            try draft.save()
            done()
        } catch SharedOrder.Failure.occupied {
            label.text = "Open Cubby and finish reviewing the previous order first."
        } catch { label.text = "Couldn’t save this order on this device." }
    }

    @objc private func done() { extensionContext?.completeRequest(returningItems: nil) }
}
