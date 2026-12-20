// Deliberately empty preload.
//
// Windows opened through webContents.setWindowOpenHandler inherit the opener's
// webPreferences, which would otherwise inject the whole V UI (and
// its Node-capable preload) into Google's own sign-in pages. Google's OAuth
// popups get this file instead: same shape, zero side effects, zero UI.
export {};
