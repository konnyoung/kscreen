// kscreen-cursor (macOS): a tiny Node addon that keeps the mouse from stalling the share.
//
// On every mouse move over a page, Chromium asks +[NSCursor currentSystemCursor] whether macOS reset
// the cursor and, if so, sets the page's cursor again (render_widget_host_view_cocoa.mm). That is a
// round trip to the WindowServer on the app's main thread, the same one that receives the captured
// frames. Where it is slow (8-22 ms measured with a third-party GPU driver) the frames wait behind
// the mouse events and the share drops from ~50 to ~20 FPS while the pointer is over kScreen.
//
// The answer is a new object each time and Chromium compares pointers, so the cursor is set again
// anyway: returning nil on the main thread keeps that and skips the round trip. Other threads (screen
// capturers that draw the pointer) still get the real cursor.
//
// Built by scripts/build-cursor-mac.js. No Node headers needed: it calls no Node-API function.
#import <AppKit/AppKit.h>
#import <objc/runtime.h>
#import <pthread.h>

static NSCursor *(*originalCurrentSystemCursor)(id, SEL);

static NSCursor *currentSystemCursor(id self, SEL cmd) {
  return pthread_main_np() ? nil : originalCurrentSystemCursor(self, cmd);
}

__attribute__((visibility("default"))) void *napi_register_module_v1(void *env, void *exports) {
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    Method method = class_getClassMethod(NSCursor.class, NSSelectorFromString(@"currentSystemCursor"));
    if (!method) return;
    originalCurrentSystemCursor = (NSCursor *(*)(id, SEL))method_getImplementation(method);
    method_setImplementation(method, (IMP)currentSystemCursor);
  });
  return exports;
}
