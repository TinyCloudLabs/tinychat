// Trusted signing runner only. Neither the App ID nor the certificate comes from the build artifact.
import CryptoKit
import Foundation

private let bundleID = "xyz.tinycloud.exo"
private let mobileBundleID = "xyz.tinycloud.home"
private let direct = "MAC_APP_DIRECT"
struct ProvisionError: Error { let message: String; init(_ message: String) { self.message = message } }

private func base64url(_ data: Data) -> String {
    data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
        .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
}

// The bearer is never passed on a command line or sent to a redirect target.
private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

struct Connect {
    let signer: P256.Signing.PrivateKey
    let keyID: String
    let issuer: String
    var inspectionID: String?
    private let session = URLSession(configuration: .ephemeral, delegate: NoRedirect(), delegateQueue: nil)

    func token() throws -> String {
        let now = Int(Date().timeIntervalSince1970)
        let header = try JSONSerialization.data(withJSONObject: ["alg":"ES256", "typ":"JWT", "kid":keyID])
        var payload: [String: Any] = ["iss":issuer, "aud":"appstoreconnect-v1", "iat":now, "exp":now + 120]
        if let inspectionID {
            payload["scope"] = ["GET /v1/bundleIds?filter[identifier]=\(inspectionID)"]
        }
        let claims = try JSONSerialization.data(withJSONObject: payload)
        let input = base64url(header) + "." + base64url(claims)
        return try input + "." + base64url(signer.signature(for: Data(input.utf8)).rawRepresentation)
    }

    func request(_ path: String, _ query: [URLQueryItem], _ body: Data?) async throws -> Data {
        var url = URLComponents(string: "https://api.appstoreconnect.apple.com")!
        url.path = "/v1/" + path
        if !query.isEmpty { url.queryItems = query }
        var request = URLRequest(url: url.url!, timeoutInterval: 30)
        request.setValue("Bearer " + (try token()), forHTTPHeaderField: "Authorization")
        if let body {
            request.httpMethod = "POST"
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (data, response) = try await session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == (body == nil ? 200 : 201) else {
            throw ProvisionError("Apple returned HTTP \(status) for \(request.httpMethod ?? "GET") \(path). Check the team key's Certificates, Identifiers & Profiles access.")
        }
        return data
    }
}

private struct Resource: Decodable {
    struct Attributes: Decodable {
        let identifier, platform, seedId, certificateType, certificateContent, profileType, profileState, profileContent: String?
    }
    let id: String
    let attributes: Attributes
}
private struct Page: Decodable {
    struct Links: Decodable { let next: String? }
    let data: [Resource]
    let links: Links
}
private struct Created: Decodable { let data: Resource }

private struct Directory {
    let get: (String, [URLQueryItem]) async throws -> Data

    func list(_ path: String, _ filters: [URLQueryItem] = []) async throws -> [Resource] {
        var result: [Resource] = []
        let query = filters + [URLQueryItem(name: "limit", value: "200")]
        var items = query
        while true {
            let page = try JSONDecoder().decode(Page.self, from: await get(path, items))
            result.append(contentsOf: page.data)
            guard let next = page.links.next else { return result }
            // Never follow an arbitrary URL with the team bearer.
            guard let cursor = URLComponents(string: next)?.queryItems?.first(where: { $0.name == "cursor" }),
                  cursor.value != nil, !items.contains(cursor) else { throw ProvisionError("Invalid Apple pagination cursor") }
            items = query + [cursor]
        }
    }

    func bundleIDs(for bundleID: String) async throws -> [Resource] {
        try await list("bundleIds", [.init(name: "filter[identifier]", value: bundleID)])
    }

    func macAppID(for bundleID: String) async throws -> Resource {
        let bundles = try await bundleIDs(for: bundleID)
        let exact = bundles.filter { $0.attributes.identifier == bundleID }
        guard !exact.isEmpty else {
            throw ProvisionError("No exact App ID for \(bundleID) is visible to the release key. Check the Apple team and registration.")
        }
        let mac = exact.filter { ["MAC_OS", "UNIVERSAL"].contains($0.attributes.platform) }
        guard !mac.isEmpty else {
            let reason = exact.allSatisfy { $0.attributes.platform == "IOS" } ? "iOS only" : "unknown or missing platform"
            throw ProvisionError("App ID \(bundleID) exists but is not Mac-compatible (\(reason)).")
        }
        guard mac.count == 1 else {
            throw ProvisionError("Multiple Mac-compatible App IDs match \(bundleID). Check for duplicate registrations.")
        }
        return mac[0]
    }
}

struct Provisioner {
    let team: String
    let certificate: Data
    let request: (String, [URLQueryItem], Data?) async throws -> Data
    let decodeCMS: (Data) throws -> Data

    private func matching(_ profile: Resource) throws -> Data? {
        let a = profile.attributes
        guard a.profileType == direct, a.profileState == "ACTIVE" else { return nil }
        guard let content = a.profileContent, let bytes = Data(base64Encoded: content) else {
            throw ProvisionError("Apple did not return Developer ID profile content")
        }
        let plist = try PropertyListSerialization.propertyList(from: decodeCMS(bytes), format: nil) as? [String: Any]
        guard let expiration = plist?["ExpirationDate"] as? Date, expiration > Date(),
              plist?["ProvisionsAllDevices"] as? Bool == true,
              let certs = plist?["DeveloperCertificates"] as? [Data], certs.contains(certificate),
              let entitlements = plist?["Entitlements"] as? [String: Any],
              entitlements["com.apple.application-identifier"] as? String == "\(team).\(bundleID)",
              entitlements["com.apple.developer.team-identifier"] as? String == team else { return nil }
        return bytes
    }

    private func signingCertificate(in directory: Directory) async throws -> Resource {
        let types = ["DEVELOPER_ID_APPLICATION", "DEVELOPER_ID_APPLICATION_G2"]
        let certificates = try await directory.list("certificates", [.init(name: "filter[certificateType]", value: types.joined(separator: ","))])
        let matches = certificates.filter { c in
            guard let type = c.attributes.certificateType, types.contains(type), let content = c.attributes.certificateContent else { return false }
            return Data(base64Encoded: content) == certificate
        }
        guard matches.count == 1 else { throw ProvisionError("Expected one Developer ID Application certificate matching the imported signing identity") }
        return matches[0]
    }

    // Only the explicit bootstrap path can register. A partial response, conflicting
    // platform, duplicate, or unexpected prefix is never evidence of absence.
    private func initialAppID(in directory: Directory) async throws -> String {
        func verified(_ rows: [Resource]) throws -> String {
            guard rows.count == 1, let row = rows.first, !row.id.isEmpty,
                  row.attributes.identifier == bundleID, row.attributes.seedId == team,
                  ["MAC_OS", "UNIVERSAL"].contains(row.attributes.platform) else {
                throw ProvisionError("Desktop App ID or signing prefix is ambiguous or mismatched; stopping")
            }
            return row.id
        }
        let existing = try await directory.bundleIDs(for: bundleID)
        if !existing.isEmpty { return try verified(existing) }

        let body = try JSONSerialization.data(withJSONObject: ["data": [
            "type": "bundleIds", "attributes": [
                "identifier": bundleID, "name": "TinyCloud One Mac", "platform": "UNIVERSAL", "seedId": team
            ]
        ]])
        // No retries or updates on a conflict. An interrupted write must be inspected first.
        let created = try JSONDecoder().decode(Created.self, from: await request("bundleIds", [], body))
        let id = try verified([created.data])
        guard try await verified(directory.bundleIDs(for: bundleID)) == id else {
            throw ProvisionError("Apple did not confirm the registered desktop App ID")
        }
        print("Verified new desktop App ID \(bundleID) on the signing team")
        return id
    }

    func resolve(registerIfMissing: Bool = false) async throws -> Data {
        let directory = Directory { try await request($0, $1, nil) }
        let id: String
        let verifiedSigner: Resource?
        if registerIfMissing {
            // Prove the API key can see this exact signing certificate before any write.
            verifiedSigner = try await signingCertificate(in: directory)
            id = try await initialAppID(in: directory)
        } else {
            verifiedSigner = nil
            id = try await directory.macAppID(for: bundleID).id
        }
        for profile in try await directory.list("bundleIds/\(id)/profiles") {
            if let bytes = try matching(profile) { return bytes }
        }
        let cert: Resource
        if let verifiedSigner { cert = verifiedSigner }
        else { cert = try await signingCertificate(in: directory) }
        // Issue a profile for these verified resources. Never edit capabilities or revoke profiles.
        let body = try JSONSerialization.data(withJSONObject: ["data": [
            "type": "profiles", "attributes": ["name": "TinyCloud One Mac \(cert.id) \(UUID().uuidString)", "profileType": direct],
            "relationships": ["bundleId": ["data": ["type": "bundleIds", "id": id]],
                              "certificates": ["data": [["type": "certificates", "id": cert.id]]]]
        ]])
        let created = try JSONDecoder().decode(Created.self, from: await request("profiles", [], body))
        guard let bytes = try matching(created.data) else { throw ProvisionError("Issued profile does not authorize this team, Mac App ID and certificate") }
        return bytes
    }
}

private enum DesktopProfile {
    static func run() async {
        let env = ProcessInfo.processInfo.environment
        let inspect = CommandLine.arguments.dropFirst().elementsEqual(["--inspect-app-id"])
        guard inspect || CommandLine.arguments.count == 1 else { exit(64) }
        guard let keyID = env["APPLE_API_KEY"], let issuer = env["APPLE_API_ISSUER"],
              let keyPath = env["APPLE_API_KEY_PATH"] else { exit(64) }
        do {
            let key = try P256.Signing.PrivateKey(pemRepresentation: String(contentsOfFile: keyPath, encoding: .utf8))
            if inspect {
                let target = env["INSPECT_MOBILE_ID"] == "true" ? mobileBundleID : bundleID
                let api = Connect(signer: key, keyID: keyID, issuer: issuer, inspectionID: target)
                let directory = Directory { try await api.request($0, $1, nil) }
                let match = try await directory.macAppID(for: target)
                let platform = match.attributes.platform == "UNIVERSAL" ? "UNIVERSAL" : "MAC_OS"
                print("One Mac-compatible App ID for \(target) is visible to the release key (\(platform)). No changes made.")
                return
            }
            guard let team = env["APPLE_TEAM_ID"], let dir = env["EXO_SECRETS"] else { exit(64) }
            let api = Connect(signer: key, keyID: keyID, issuer: issuer)
            let cert = try Data(contentsOf: URL(fileURLWithPath: dir + "/developer-id.der"))
            let file = URL(fileURLWithPath: dir + "/desktop.provisionprofile")
            let provisioner = Provisioner(team: team, certificate: cert, request: api.request) { content in
                try content.write(to: file, options: .atomic)
                let decoder = Process(), pipe = Pipe()
                decoder.executableURL = URL(fileURLWithPath: "/usr/bin/security")
                decoder.arguments = ["cms", "-D", "-i", file.path]
                decoder.standardOutput = pipe
                try decoder.run()
                let plist = pipe.fileHandleForReading.readDataToEndOfFile()
                decoder.waitUntilExit()
                guard decoder.terminationStatus == 0 else { throw ProvisionError("Could not decode Apple provisioning profile") }
                return plist
            }
            // The final CMS decoded above is the exact file to embed. On error
            // the caller exits before moving anything into the application.
            _ = try await provisioner.resolve(registerIfMissing: env["REGISTER_DESKTOP_ID"] == "true")
        } catch {
            let fallback = inspect ? "Could not inspect the desktop App ID" : "Could not obtain a verified Mac Developer ID profile from Apple"
            let reason = (error as? ProvisionError)?.message ?? fallback
            print("::error::\(reason)")
            exit(1)
        }
    }
}

#if !PROFILE_TEST
await DesktopProfile.run()
#endif
