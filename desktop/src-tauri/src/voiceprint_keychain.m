#import <Foundation/Foundation.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <Security/Security.h>

// A fresh local app-data directory must not inherit an orphaned Keychain entry.
// This non-secret marker survives app updates, but is never restored from backup.
static NSData *installationMarker(void) {
    NSFileManager *files = NSFileManager.defaultManager;
    NSURL *support = [files URLForDirectory:NSApplicationSupportDirectory
                                   inDomain:NSUserDomainMask appropriateForURL:nil create:YES error:nil];
    NSURL *dir = [support URLByAppendingPathComponent:@"xyz.tinycloud.exo/VoiceprintRenewal" isDirectory:YES];
    if (!dir || ![files createDirectoryAtURL:dir withIntermediateDirectories:YES attributes:nil error:nil] ||
        ![dir setResourceValue:@YES forKey:NSURLIsExcludedFromBackupKey error:nil]) {
        return nil;
    }
    NSURL *url = [dir URLByAppendingPathComponent:@"installation"];
    NSError *error = nil;
    NSData *marker = [NSData dataWithContentsOfURL:url options:0 error:&error];
    if (!marker && [error.domain isEqual:NSCocoaErrorDomain] && error.code == NSFileReadNoSuchFileError) {
        uuid_t bytes;
        [NSUUID.UUID getUUIDBytes:bytes];
        marker = [NSData dataWithBytes:bytes length:sizeof(bytes)];
        if (![marker writeToURL:url options:NSDataWritingWithoutOverwriting error:nil]) return nil;
    }
    return marker.length == sizeof(uuid_t) ? marker : nil;
}

// Always select the Data Protection Keychain. The legacy macOS file Keychain
// doesn't enforce ThisDeviceOnly or the non-interactive authentication context.
static NSMutableDictionary *slot(void) {
    LAContext *context = [LAContext new];
    context.interactionNotAllowed = YES;
    return [@{
        (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService: @"xyz.tinycloud.exo.voiceprint-renewal",
        (__bridge id)kSecAttrAccount: @"current",
        (__bridge id)kSecUseDataProtectionKeychain: @YES,
        (__bridge id)kSecAttrSynchronizable: @NO,
        (__bridge id)kSecUseAuthenticationContext: context,
    } mutableCopy];
}

// On success the caller owns the returned NSData, or gets NULL for an absent slot.
bool exo_renewal_read(CFTypeRef *result) {
    @autoreleasepool {
        NSData *marker = installationMarker();
        if (!marker) return false;
        NSMutableDictionary *query = slot();
        query[(__bridge id)kSecAttrGeneric] = marker;
        query[(__bridge id)kSecReturnData] = @YES;
        OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, result);
        if (status == errSecItemNotFound) {
            *result = NULL;
            return true;
        }
        return status == errSecSuccess && *result != NULL;
    }
}

bool exo_renewal_write(const uint8_t *bytes, size_t length) {
    @autoreleasepool {
        NSData *marker = installationMarker();
        if (!marker) return false;
        NSMutableDictionary *query = slot();
        NSDictionary *changes = @{
            (__bridge id)kSecAttrGeneric: marker,
            (__bridge id)kSecAttrAccessible: (__bridge id)kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly,
            (__bridge id)kSecValueData: [NSData dataWithBytesNoCopy:(void *)bytes length:length freeWhenDone:NO],
        };
        // Rotate in place, including the installation tag. Never delete on a failed update.
        OSStatus status = SecItemUpdate((__bridge CFDictionaryRef)query, (__bridge CFDictionaryRef)changes);
        if (status != errSecItemNotFound) return status == errSecSuccess;
        [query addEntriesFromDictionary:changes];
        return SecItemAdd((__bridge CFDictionaryRef)query, NULL) == errSecSuccess;
    }
}

bool exo_renewal_clear(void) {
    @autoreleasepool {
        OSStatus status = SecItemDelete((__bridge CFDictionaryRef)slot());
        return status == errSecSuccess || status == errSecItemNotFound;
    }
}
