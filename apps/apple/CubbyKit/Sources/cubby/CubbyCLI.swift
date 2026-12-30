import ArgumentParser
import CubbyKit

@main
struct CubbyCLI: AsyncParsableCommand {
    static let configuration = CommandConfiguration(
        commandName: "cubby",
        abstract:
            "Cubby CLI for authentication, catalog and API operations, standalone image companion, and fixture tools.",
        subcommands: [
            Version.self, Auth.self, Call.self, Entity.self, Scan.self, Search.self, Parse.self,
            Photo.self, HeadlessProductEdit.self, HeadlessPhotoImport.self,
            CompanionCommand.self,
        ] + platformCommands
    )

    private static var platformCommands: [any ParsableCommand.Type] {
        #if os(macOS)
            [ChatGptCommand.self]
        #else
            []
        #endif
    }
}

extension CubbyCLI {
    struct Version: AsyncParsableCommand {
        static let configuration = CommandConfiguration(
            abstract: "Print the CubbyKit package version."
        )

        func run() async throws {
            print(CubbyKitInfo.version)
        }
    }
}
