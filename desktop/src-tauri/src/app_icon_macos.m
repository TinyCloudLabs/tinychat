#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#include <stddef.h>
#include <stdint.h>

static void *kExoAppIconAppearanceContext = &kExoAppIconAppearanceContext;

@interface ExoAppIconObserver : NSObject
@property(nonatomic, strong) NSImage *lightIcon;
@property(nonatomic, strong) NSImage *darkIcon;
- (void)applyIcon;
@end

static ExoAppIconObserver *gExoAppIconObserver = nil;

@implementation ExoAppIconObserver

- (void)applyIcon {
    if (!NSApp) return;
    NSAppearance *appearance = NSApp.effectiveAppearance;
    NSAppearanceName match = [appearance bestMatchFromAppearancesWithNames:@[
        NSAppearanceNameAqua,
        NSAppearanceNameDarkAqua,
    ]];
    NSImage *icon = [match isEqualToString:NSAppearanceNameDarkAqua]
        ? self.darkIcon
        : self.lightIcon;
    if (icon && NSApp.applicationIconImage != icon) {
        NSApp.applicationIconImage = icon;
    }
}

- (void)observeValueForKeyPath:(NSString *)keyPath
                      ofObject:(id)object
                        change:(NSDictionary<NSKeyValueChangeKey, id> *)change
                       context:(void *)context {
    if (context == kExoAppIconAppearanceContext &&
        [keyPath isEqualToString:@"effectiveAppearance"]) {
        if ([NSThread isMainThread]) {
            [self applyIcon];
        } else {
            dispatch_async(dispatch_get_main_queue(), ^{
                [self applyIcon];
            });
        }
        return;
    }
    [super observeValueForKeyPath:keyPath ofObject:object change:change context:context];
}

@end

void exo_app_icon_install(const uint8_t *light_bytes,
                          size_t light_len,
                          const uint8_t *dark_bytes,
                          size_t dark_len) {
    if (!light_bytes || light_len == 0 || !dark_bytes || dark_len == 0) return;
    NSData *lightData = [NSData dataWithBytes:light_bytes length:light_len];
    NSData *darkData = [NSData dataWithBytes:dark_bytes length:dark_len];
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!NSApp) return;
        NSImage *light = [[NSImage alloc] initWithData:lightData];
        NSImage *dark = [[NSImage alloc] initWithData:darkData];
        if (!light || !dark) return;
        if (!gExoAppIconObserver) {
            ExoAppIconObserver *observer = [[ExoAppIconObserver alloc] init];
            observer.lightIcon = light;
            observer.darkIcon = dark;
            [NSApp addObserver:observer
                    forKeyPath:@"effectiveAppearance"
                       options:NSKeyValueObservingOptionNew
                       context:kExoAppIconAppearanceContext];
            gExoAppIconObserver = observer;
        }
        [gExoAppIconObserver applyIcon];
    });
}
