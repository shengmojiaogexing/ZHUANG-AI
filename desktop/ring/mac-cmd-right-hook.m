/* ============================================================================
 * mac-cmd-right-hook.m — Aurora Studio macOS ⌘ Command + 鼠标右键 轻点唤出钩子
 *
 * 编译（Universal arm64 + x86_64，macOS 11+）：
 *   clang -fobjc-arc -O2 -mmacosx-version-min=11.0 -arch arm64 -arch x86_64 \
 *     -framework Cocoa -framework ApplicationServices \
 *     ring/mac-cmd-right-hook.m -o build/mac-cmd-right-hook
 *
 * 协议与 Windows win-alt-right-hook.exe 保持 100% 一致：
 *   - 参数 1：global | photoshop | off
 *   - 监听父进程 stdin EOF，主程序退出时立即退出绝不残留
 *   - stdout 行输出：READY:active / READY:listen / TRIGGER / ERR:ACCESSIBILITY
 * ========================================================================== */

#import <Cocoa/Cocoa.h>
#import <ApplicationServices/ApplicationServices.h>
#include <pthread.h>
#include <unistd.h>
#include <math.h>
#include <string.h>
#include <stdio.h>
#include <stdlib.h>

static const double TAP_MAX_DIST_PX = 8.0;
static const uint64_t TAP_MAX_DURATION_MS = 450;

static CFMachPortRef gTap = NULL;
static BOOL gListenOnly = NO;
static char gScope[32] = "global";

static BOOL gTracking = NO;
static BOOL gSwallowing = NO;
static BOOL gDragged = NO;
static CGPoint gDownPt = {0, 0};
static uint64_t gDownMs = 0;

static uint64_t gCacheMs = 0;
static BOOL gCacheAllowed = NO;

static uint64_t nowMs(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)(ts.tv_nsec / 1000000ULL);
}

static void emitLine(const char *line) {
    if (!line) return;
    fputs(line, stdout);
    fputc('\n', stdout);
    fflush(stdout);
}

static void *stdinWatcher(void *arg) {
    (void)arg;
    char buf[64];
    while (1) {
        ssize_t n = read(STDIN_FILENO, buf, sizeof(buf));
        if (n <= 0) {
            _exit(0);
        }
    }
    return NULL;
}

static BOOL isAllowedForeground(void) {
    if (strcmp(gScope, "global") == 0) return YES;
    if (strcmp(gScope, "off") == 0) return NO;

    uint64_t now = nowMs();
    if (gCacheMs > 0 && now >= gCacheMs && (now - gCacheMs) < 800) {
        return gCacheAllowed;
    }

    BOOL allowed = NO;
    @autoreleasepool {
        NSRunningApplication *front = [[NSWorkspace sharedWorkspace] frontmostApplication];
        NSString *name = front.localizedName ?: @"";
        NSString *bid = front.bundleIdentifier ?: @"";
        NSString *combined = [[NSString stringWithFormat:@"%@ %@", name, bid] lowercaseString];
        if ([combined containsString:@"photoshop"] ||
            [combined containsString:@"aurora"] ||
            [combined containsString:@"zhuang-ai"] ||
            [combined containsString:@"electron"]) {
            allowed = YES;
        }
    }
    gCacheMs = now;
    gCacheAllowed = allowed;
    return allowed;
}

static CGEventRef eventTapCallback(CGEventTapProxy proxy, CGEventType type, CGEventRef event, void *refcon) {
    (void)proxy;
    (void)refcon;

    if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) {
        if (gTap != NULL) {
            CGEventTapEnable(gTap, true);
        }
        return event;
    }

    if (type == kCGEventRightMouseDown) {
        CGEventFlags flags = CGEventGetFlags(event);
        BOOL cmdDown = (flags & kCGEventFlagMaskCommand) != 0;
        BOOL otherMod = (flags & (kCGEventFlagMaskControl | kCGEventFlagMaskAlternate)) != 0;
        if (cmdDown && !otherMod && isAllowedForeground()) {
            gTracking = YES;
            gDragged = NO;
            gDownPt = CGEventGetLocation(event);
            gDownMs = nowMs();
            if (!gListenOnly) {
                // 拦截右键按下，避免 Photoshop 弹出原生右键图层菜单遮挡圆环
                gSwallowing = YES;
                return NULL;
            }
        } else {
            gTracking = NO;
            gSwallowing = NO;
        }
        return event;
    }

    if (type == kCGEventRightMouseDragged) {
        if (gTracking) {
            CGPoint pt = CGEventGetLocation(event);
            if (fabs(pt.x - gDownPt.x) > TAP_MAX_DIST_PX || fabs(pt.y - gDownPt.y) > TAP_MAX_DIST_PX) {
                gDragged = YES;
            }
            if (gSwallowing) return NULL;
        }
        return event;
    }

    if (type == kCGEventRightMouseUp) {
        if (gTracking) {
            BOOL wasSwallowing = gSwallowing;
            gTracking = NO;
            gSwallowing = NO;
            uint64_t elapsed = nowMs() - gDownMs;
            CGPoint pt = CGEventGetLocation(event);
            BOOL withinDist = fabs(pt.x - gDownPt.x) <= TAP_MAX_DIST_PX && fabs(pt.y - gDownPt.y) <= TAP_MAX_DIST_PX;
            if (!gDragged && withinDist && elapsed <= TAP_MAX_DURATION_MS) {
                emitLine("TRIGGER");
            }
            if (wasSwallowing) return NULL;
        }
        return event;
    }

    return event;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc > 1 && argv[1] != NULL) {
            if (strcmp(argv[1], "--self-test") == 0) {
                emitLine("SELFTEST_OK");
                return 0;
            }
            strncpy(gScope, argv[1], sizeof(gScope) - 1);
            gScope[sizeof(gScope) - 1] = '\0';
        }

        if (strcmp(gScope, "off") == 0) {
            return 0;
        }

        // 启动父进程 stdin 监听线程，主程序退出即同步退出
        pthread_t tid;
        if (pthread_create(&tid, NULL, stdinWatcher, NULL) == 0) {
            pthread_detach(tid);
        }

        CGEventMask mask = CGEventMaskBit(kCGEventRightMouseDown) |
                           CGEventMaskBit(kCGEventRightMouseDragged) |
                           CGEventMaskBit(kCGEventRightMouseUp);

        // 优先主动拦截模式（可屏蔽 PS 右键菜单），若未授辅助功能权限则尝试只读监听模式
        gListenOnly = NO;
        gTap = CGEventTapCreate(kCGSessionEventTap,
                                kCGHeadInsertEventTap,
                                kCGEventTapOptionDefault,
                                mask,
                                eventTapCallback,
                                NULL);
        if (gTap == NULL) {
            gListenOnly = YES;
            gTap = CGEventTapCreate(kCGSessionEventTap,
                                    kCGHeadInsertEventTap,
                                    kCGEventTapOptionListenOnly,
                                    mask,
                                    eventTapCallback,
                                    NULL);
        }

        if (gTap == NULL) {
            emitLine("ERR:ACCESSIBILITY");
            return 2;
        }

        CFRunLoopSourceRef source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, gTap, 0);
        if (source == NULL) {
            CFRelease(gTap);
            gTap = NULL;
            emitLine("ERR:RUNLOOP");
            return 3;
        }

        CFRunLoopAddSource(CFRunLoopGetCurrent(), source, kCFRunLoopCommonModes);
        CGEventTapEnable(gTap, true);

        emitLine(gListenOnly ? "READY:listen" : "READY:active");

        CFRunLoopRun();

        CFRelease(source);
        CFRelease(gTap);
        gTap = NULL;
    }
    return 0;
}
