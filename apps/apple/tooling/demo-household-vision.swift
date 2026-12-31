import Foundation
import ImageIO

@main
struct DemoHouseholdVision {
    struct Story: Decodable {
        let photos: [Photo]
    }

    struct Photo: Decodable {
        let file: String
        let food: Bool
        let vision: Result?
    }

    struct Result: Codable {
        let food: Bool
        let labels: [PhotoClassification]
    }

    static func main() async throws {
        let storyURL = URL(fileURLWithPath: CommandLine.arguments[1])
        let story = try JSONDecoder().decode(Story.self, from: Data(contentsOf: storyURL))
        let recording = CommandLine.arguments.dropFirst(2).contains("--json")
        var results: [String: Result] = [:]
        var changed = false
        for photo in story.photos {
            let url = storyURL.deletingLastPathComponent().appending(path: "photos/\(photo.file)")
            // Use the same 512px input size as the library's classification sweep.
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: 512,
            ]
            guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
                let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
            else { throw CocoaError(.fileReadCorruptFile, userInfo: [NSURLErrorKey: url]) }
            let observations = try await PhotoClassifier.classify(image)
            let foodLabel = observations.first(where: { $0.identifier == "food" })
            // Measure Vision's raw food signal against the story. Shelf eligibility also
            // considers rival labels, screenshots and membership in the library.
            let food = (foodLabel?.confidence ?? 0) >= 0.2
            var labels = Array(observations.prefix(5))
            if let foodLabel, !labels.contains(foodLabel) { labels.append(foodLabel) }
            results[photo.file] = Result(food: food, labels: labels)
            if !recording {
                if food != photo.food {
                    print("\(photo.file): expected food=\(photo.food), Vision food=\(food)")
                }
                if food != photo.vision?.food {
                    print("\(photo.file): Vision changed from the recorded run")
                    changed = true
                }
            }
        }
        if recording {
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
            print(String(decoding: try encoder.encode(results), as: UTF8.self))
        } else {
            print("Compared \(results.count) photos with the story and recorded Vision results.")
            if changed { Foundation.exit(1) }
        }
    }
}
