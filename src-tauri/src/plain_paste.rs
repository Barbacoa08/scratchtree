use objc2::{sel, MainThreadMarker};
use objc2_app_kit::{NSApplication, NSEventModifierFlags};
use objc2_foundation::ns_string;

/// WKWebView has no default Shift-Command-V binding. Route the standard
/// action through the responder chain so only the focused control receives it.
pub(crate) fn install() -> Option<()> {
    let main = MainThreadMarker::new()?;
    let edit = NSApplication::sharedApplication(main)
        .mainMenu()?
        .itemWithTitle(ns_string!("Edit"))?
        .submenu()?;
    let paste = edit.indexOfItemWithTitle(ns_string!("Paste"));
    if paste < 0 {
        return None;
    }
    // SAFETY: pasteAsPlainText: is the standard single-sender AppKit action.
    // AppKit resolves the focused responder without an app clipboard read.
    let item = unsafe {
        edit.insertItemWithTitle_action_keyEquivalent_atIndex(
            ns_string!("Paste as Plain Text"),
            Some(sel!(pasteAsPlainText:)),
            ns_string!("v"),
            paste + 1,
        )
    };
    item.setKeyEquivalentModifierMask(NSEventModifierFlags::Command | NSEventModifierFlags::Shift);
    Some(())
}
