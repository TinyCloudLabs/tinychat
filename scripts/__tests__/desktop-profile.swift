
// Executed with the trusted profile resolver and -DPROFILE_TEST on unsigned macOS CI.
// This process has no Apple credentials, Keychain access or network dependency.
#if PROFILE_TEST
import Foundation
import CryptoKit

private func profileTests() async throws {
    let key = P256.Signing.PrivateKey()
    let jwt = try Connect(signer: key, keyID: "test", issuer: "example").token().split(separator: ".")
    let input = Data(jwt.prefix(2).joined(separator: ".").utf8)
    let encoded = jwt[2].replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    let signature = try P256.Signing.ECDSASignature(rawRepresentation: Data(base64Encoded: encoded + "==")!)
    precondition(key.publicKey.isValidSignature(signature, for: input))

    for target in ["xyz.tinycloud.exo", "xyz.tinycloud.home"] {
        let scoped = try Connect(signer: key, keyID: "test", issuer: "example", inspectionID: target).token()
        var payload = scoped.split(separator: ".")[1].replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        payload += String(repeating: "=", count: (4 - payload.count % 4) % 4)
        let claims = try JSONSerialization.jsonObject(with: Data(base64Encoded: payload)!) as! [String: Any]
        precondition(claims["scope"] as? [String] == ["GET /v1/bundleIds?filter[identifier]=\(target)"])
    }

    typealias JSON = [String: Any]
    let teamID = "ABCDE12345", identifier = "xyz.tinycloud.exo"
    let cert = Data([1, 2, 3]), other = Data([4, 5, 6])
    func profile(_ app: String = identifier, leaf: Data = cert, expiry: Date = .distantFuture, team: String = teamID) throws -> JSON {
        let plist: JSON = ["ProvisionsAllDevices": true, "ExpirationDate": expiry, "DeveloperCertificates": [leaf],
                           "Entitlements": ["com.apple.application-identifier": "\(teamID).\(app)", "com.apple.developer.team-identifier": team]]
        let bytes = try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
        return ["id":"profile", "attributes":["profileState":"ACTIVE", "profileType":"MAC_APP_DIRECT", "profileContent":bytes.base64EncodedString()]]
    }
    let valid = try profile(), expired = try profile(expiry: .distantPast)
    let wrong = try [profile("another.app"), profile(leaf: other), profile(team: "ZZZZZ99999"), expired]
    let bundle: JSON = ["id":"mac", "attributes":["identifier":identifier, "platform":"UNIVERSAL", "seedId":teamID]]
    func certificateRow(_ id: String, _ der: Data) -> JSON {
        ["id":id, "attributes":["certificateType":"DEVELOPER_ID_APPLICATION_G2", "certificateContent":der.base64EncodedString()]]
    }
    var writes = 0
    var registrations = 0
    func exercise(existing: [JSON], bundles: [JSON] = [bundle], issued: JSON = valid, includeSigner: Bool = true,
                  register: Bool = false, created: JSON = bundle, confirmed: JSON = bundle) async throws -> Data {
        var registered = false
        var fetchedSigner = false
        let provisioner = Provisioner(team: teamID, certificate: cert, request: { path, query, body in
            var rows: [JSON], links: JSON = [:]
            switch path {
            case "bundleIds":
                if let body {
                    precondition(register && !registered && fetchedSigner && bundles.isEmpty && query.isEmpty)
                    let json = try JSONSerialization.jsonObject(with: body) as! NSDictionary
                    precondition(json.isEqual(["data":["type":"bundleIds", "attributes":[
                        "identifier":identifier, "name":"TinyCloud One Mac", "platform":"UNIVERSAL", "seedId":teamID
                    ]]]))
                    registrations += 1
                    registered = true
                    return try JSONSerialization.data(withJSONObject: ["data":created])
                }
                precondition(query.contains(.init(name: "filter[identifier]", value: identifier)))
                rows = registered ? [confirmed] : bundles
            case "bundleIds/mac/profiles":
                if query.contains(URLQueryItem(name:"cursor", value:"second")) { rows = existing }
                else { rows = wrong; links["next"] = "https://example.invalid/ignored?cursor=second" }
            case "certificates":
                fetchedSigner = true
                rows = [certificateRow("old", other)]
                if includeSigner { rows.append(certificateRow("current", cert)) }
            case "profiles":
                let request = try JSONSerialization.jsonObject(with: body!) as! JSON
                let data = request["data"] as! JSON
                let relationships = data["relationships"] as! JSON
                let ids = (relationships["certificates"] as! JSON)["data"] as! [[String:String]]
                let app = (relationships["bundleId"] as! JSON)["data"] as! [String:String]
                precondition(ids == [["type":"certificates", "id":"current"]] && app == ["type":"bundleIds", "id":"mac"])
                precondition((data["attributes"] as! JSON)["profileType"] as? String == "MAC_APP_DIRECT")
                writes += 1
                return try JSONSerialization.data(withJSONObject: ["data":issued])
            default: fatalError("Unexpected operation")
            }
            precondition(body == nil)
            return try JSONSerialization.data(withJSONObject: ["data":rows, "links":links])
        }, decodeCMS: { $0 })
        return try await provisioner.resolve(registerIfMissing: register)
    }
    let reused = try await exercise(existing: [valid])
    precondition(writes == 0)
    let issued = try await exercise(existing: [])
    precondition(writes == 1 && reused == issued)
    let ios: JSON = ["id":"phone", "attributes":["identifier":identifier, "platform":"IOS"]]
    let unknown: JSON = ["id":"unknown", "attributes":["identifier":identifier]]
    let unrelated: JSON = ["id":"other", "attributes":["identifier":identifier + ".widget", "platform":"MAC_OS"]]
    let cases: [([JSON], String)] = [
        ([], "No exact App ID"), ([unrelated], "No exact App ID"), ([ios], "iOS only"),
        ([unknown], "unknown or missing platform"), ([bundle, bundle], "Multiple Mac-compatible")
    ]
    for (bundles, reason) in cases {
        do { _ = try await exercise(existing: [], bundles: bundles); fatalError("Invalid App ID accepted") }
        catch let error as ProvisionError { precondition(error.message.contains(reason)) }
    }
    let directory = Directory { path, query in
        precondition(path == "bundleIds" && query.contains(.init(name: "filter[identifier]", value: identifier)))
        let mac: JSON = ["id":"desktop", "attributes":["identifier":identifier, "platform":"MAC_OS"]]
        return try JSONSerialization.data(withJSONObject: ["data":[ios, unrelated, mac], "links":[:]])
    }
    let selected = try await directory.macAppID(for: identifier)
    precondition(selected.id == "desktop")
    for platform in ["IOS", "MAC_OS", "UNIVERSAL"] {
        let home: JSON = ["id":"mobile", "attributes":["identifier":"xyz.tinycloud.home", "platform":platform]]
        let lookup = Directory { path, query in
            precondition(path == "bundleIds" && query.contains(.init(name: "filter[identifier]", value: "xyz.tinycloud.home")))
            return try JSONSerialization.data(withJSONObject: ["data":[bundle, home], "links":[:]])
        }
        do {
            let match = try await lookup.macAppID(for: mobileBundleID)
            precondition(platform != "IOS" && match.id == "mobile" && match.attributes.platform == platform)
        } catch let error as ProvisionError {
            precondition(platform == "IOS" && error.message.contains("iOS only"))
        }
        do { _ = try await exercise(existing: [], bundles: [home]); fatalError("Mobile ID accepted for desktop signing") }
        catch let error as ProvisionError { precondition(error.message.contains("No exact App ID")) }
    }
    do { _ = try await exercise(existing: [], includeSigner: false); fatalError("Mismatched signing identity accepted") }
    catch is ProvisionError {}
    precondition(writes == 1)
    for mismatch in wrong {
        do { _ = try await exercise(existing: [], issued: mismatch); fatalError("Invalid issued profile accepted") }
        catch is ProvisionError {}
    }
    precondition(registrations == 0)
    let before = writes
    let wrongPrefix: JSON = ["id":"mac", "attributes":["identifier":identifier, "platform":"UNIVERSAL", "seedId":"OTHER12345"]]
    for rows in [[ios], [bundle, ios], [bundle, bundle], [wrongPrefix], [unknown], [unrelated]] {
        do { _ = try await exercise(existing: [], bundles: rows, register: true); fatalError("Conflicting registration accepted") }
        catch is ProvisionError {}
    }
    do { _ = try await exercise(existing: [], bundles: [], includeSigner: false, register: true); fatalError("Missing signer accepted") }
    catch is ProvisionError {}
    let existing = try await exercise(existing: [valid], register: true)
    precondition(existing == reused && registrations == 0 && writes == before)
    do { _ = try await exercise(existing: [], bundles: [], register: true, created: wrongPrefix); fatalError("Wrong registration accepted") }
    catch is ProvisionError {}
    do { _ = try await exercise(existing: [], bundles: [], register: true, confirmed: unrelated); fatalError("Mismatched confirmation accepted") }
    catch is ProvisionError {}
    precondition(registrations == 2 && writes == before)
    let bootstrapped = try await exercise(existing: [], bundles: [], register: true)
    precondition(bootstrapped == issued && registrations == 3 && writes == before + 1)
    print("Developer ID: signed token, profile reuse, issuance, certificate binding, team, App ID and expiry checks passed")
}
try await profileTests()
#endif
