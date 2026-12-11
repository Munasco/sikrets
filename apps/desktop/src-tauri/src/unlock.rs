// Signs the Guard chat in with Touch ID instead of the access code.
//
// The chat page is remote and never gets a Tauri API. A script added to it asks the gateway whether
// it is signed in; if not, it navigates to UNLOCK_URL, which the webview's navigation hook cancels
// and handles here: Touch ID (or the login password), then the access code from the Keychain is
// posted to the page's own /api/login, which sets its usual session cookie. If Touch ID is
// dismissed or the Keychain has no code, the page's own access-code form stays as it was.

use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, Manager, Url};

/// What the page navigates to when it needs signing in. Cancelled before it loads anything.
pub const UNLOCK_URL: &str = "sikrets-unlock://guard";
/// Where the access code lives: `deploy/aws.sh` stores it here when it creates it.
const KEYCHAIN_SERVICE: &str = "sikrets-agent-demo";
const KEYCHAIN_ACCOUNT: &str = "access-code";
const REASON: &str = "sign in to the Guard chat";

static PROMPTING: AtomicBool = AtomicBool::new(false);

/// Runs at the start of every page load in the chat webview (top frame only).
pub fn page_script(origin: &str) -> String {
    let origin = serde_json::to_string(origin).unwrap_or_default();
    let target = serde_json::to_string(UNLOCK_URL).unwrap_or_default();
    format!(
        "(() => {{ if (location.origin !== {origin}) return; fetch('/api/me', {{ credentials: 'same-origin' }}).then((r) => r.json()).then((me) => {{ if (me.gated && !me.authed) location.href = {target}; }}).catch(() => {{}}); }})();"
    )
}

/// The navigation hook: true lets a navigation through, false cancels it.
pub fn on_navigation(app: &AppHandle, label: &'static str, origin: Url, url: &Url) -> bool {
    if url.as_str() != UNLOCK_URL {
        return true;
    }
    if !PROMPTING.swap(true, Ordering::SeqCst) {
        let app = app.clone();
        std::thread::spawn(move || {
            if touch_id(REASON) {
                if let (Some(code), Some(view)) = (access_code(), app.get_webview(label)) {
                    // Only ever hand the code to the gateway's own page.
                    if view.url().map(|u| u.origin() == origin.origin()).unwrap_or(false) {
                        let code = serde_json::to_string(&code).unwrap_or_default();
                        let _ = view.eval(format!(
                            "fetch('/api/login', {{ method: 'POST', credentials: 'same-origin', headers: {{ 'content-type': 'application/json' }}, body: JSON.stringify({{ code: {code} }}) }}).then((r) => {{ if (r.ok) location.reload(); }});"
                        ));
                    }
                }
            }
            PROMPTING.store(false, Ordering::SeqCst);
        });
    }
    false
}

/// The access code from the login Keychain, if it's there.
fn access_code() -> Option<String> {
    let out = Command::new("/usr/bin/security")
        .args(["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w"])
        .output()
        .ok()?;
    let code = String::from_utf8(out.stdout).ok()?.trim().to_string();
    (out.status.success() && !code.is_empty()).then_some(code)
}

/// Touch ID, or the login password when Touch ID isn't available. True only when the owner approved.
#[cfg(target_os = "macos")]
fn touch_id(reason: &str) -> bool {
    use block2::RcBlock;
    use objc2::runtime::Bool;
    use objc2_foundation::{NSError, NSString};
    use objc2_local_authentication::{LAContext, LAPolicy};
    use std::sync::mpsc;

    let (tx, rx) = mpsc::channel();
    unsafe {
        let context = LAContext::new();
        if context.canEvaluatePolicy_error(LAPolicy::DeviceOwnerAuthentication).is_err() {
            return false;
        }
        let reply = RcBlock::new(move |ok: Bool, _error: *mut NSError| {
            let _ = tx.send(ok.as_bool());
        });
        context.evaluatePolicy_localizedReason_reply(LAPolicy::DeviceOwnerAuthentication, &NSString::from_str(reason), &reply);
    }
    rx.recv().unwrap_or(false)
}

#[cfg(not(target_os = "macos"))]
fn touch_id(_reason: &str) -> bool {
    false
}
