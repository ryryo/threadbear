//! Feasibility-only signed-Mac probe for an exact file-input assignment.
//!
//! It is not a product Browser operation and it grants nothing. It answers one
//! runtime question: can a generated, owner-only private file reach exactly one
//! visible renderer input and come back through `File.text()`?
//!
//! It reuses the existing `webPanel` fixture token, the selected-page guard,
//! the exact local fixture origin, the owner-only `private_file` helpers, and
//! the bounded DevTools request seam in `site_data`. It adds no user path, no
//! caller selector/object id and no generic CDP command.
#![cfg(all(feature = "automation", target_os = "macos"))]

use gpui_kit::AsyncApp;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use threadbear_core::browser_data::Origin;
use threadbear_core::private_file;
use threadbear_web::PanelPage;

const TEXT: &[u8] = b"threadbear exact-file probe\n";
const TIMEOUT: Duration = Duration::from_secs(4);

struct Staged {
    folder: PathBuf,
    path: PathBuf,
    stamp: private_file::FileStamp,
}

impl Drop for Staged {
    fn drop(&mut self) {
        let _ = private_file::remove_if_same(&self.path, self.stamp);
        let _ = std::fs::remove_dir(&self.folder);
    }
}

/// `webPanel do:"file-probe"` calls this.
pub(super) async fn dispatch(cmd: &Value, cx: &mut AsyncApp) -> Result<Value, String> {
    for field in ["path", "file", "selector", "objectId"] {
        if cmd.get(field).is_some() {
            return Err("file-probe takes no path, file, selector or object id".into());
        }
    }
    let fixture = threadbear_web::fixture_identity()
        .ok_or("file-probe is unavailable outside the signed fixture launcher")?;
    if cmd["fixtureToken"].as_str() != Some(fixture.token.as_str()) {
        return Err("file-probe is not from this fixture launcher".into());
    }
    let key = cmd["key"]
        .as_str()
        .ok_or("file-probe needs a Browser page key")?;
    let (thread, tab) = key
        .strip_prefix("browser:")
        .and_then(|rest| rest.rsplit_once(':'))
        .ok_or("file-probe needs a Browser page key")?;
    if cmd["conversation"].as_str() != Some(thread) {
        return Ok(refused("not_this_conversation"));
    }

    // The existing selected-page guard, not a second page scan.
    let page = cx.update(|cx| -> Result<Option<std::rc::Rc<PanelPage>>, String> {
        if super::browser_selected(thread, cx).as_deref() != Some(tab) {
            return Ok(None);
        }
        let Some(page) = super::browser_tab_page(thread, tab, cx) else {
            return Ok(None);
        };
        if page.hidden() || page.loading() || page.pending_dialog().is_some() {
            return Ok(None);
        }
        let address = page.address();
        if !Origin::from_url(&address).is_ok_and(|origin| origin.as_str() == fixture.origin)
            || !threadbear_web::is_local_fixture_origin_url(&address)
        {
            return Ok(None);
        }
        Ok(Some(page))
    })?;
    let Some(page) = page else {
        return Ok(refused("not_selected"));
    };

    let address = page.address();
    let loads = page.loads();
    let Some(document) = page.file_document_id() else {
        return Ok(refused("no_document"));
    };
    let tree = probe(&page, "Page.getFrameTree", json!({}), cx).await?;
    let frame = &tree["frameTree"]["frame"];
    let Some(frame_id) = frame["id"].as_str().filter(|id| !id.is_empty()) else {
        return Ok(refused("no_frame"));
    };
    if frame["securityOrigin"]
        .as_str()
        .map(|origin| origin.trim_end_matches('/'))
        != Some(fixture.origin.as_str())
    {
        return Ok(refused("wrong_origin"));
    }
    let world = probe(
        &page,
        "Page.createIsolatedWorld",
        json!({
            "frameId": frame_id,
            "worldName": "threadbear-file-probe",
            "grantUniveralAccess": false,
        }),
        cx,
    )
    .await?;
    let Some(context) = world["executionContextId"]
        .as_i64()
        .filter(|context| *context > 0)
    else {
        return Ok(refused("no_context"));
    };

    // Stale + other-input setup before any assignment: the old node is
    // detached and empty, the replacement is empty, and a second input exists.
    if eval(&page, context, setup_script(), cx).await? != Value::Bool(true) {
        return Ok(failed("setup"));
    }
    let Some(object) = lookup(&page, context, cx).await? else {
        return Ok(refused("no_input"));
    };
    if !revalidate(&page, &object, cx).await? {
        release(&page, &object, cx).await;
        return Ok(failed("target_changed"));
    }
    let staged = match stage(cx) {
        Ok(staged) => staged,
        Err(_) => {
            release(&page, &object, cx).await;
            return Ok(failed("scratch"));
        }
    };
    let still_selected = cx.update(|cx| {
        super::browser_selected(thread, cx).as_deref() == Some(tab)
            && super::browser_tab_page(thread, tab, cx)
                .is_some_and(|current| Rc::ptr_eq(&current, &page))
    });
    if !still_selected || page.hidden() || page.file_document_id() != Some(document) {
        release(&page, &object, cx).await;
        return Ok(refused("not_selected"));
    }
    if set(&page, &object, &staged.path, cx).await.is_err() {
        release(&page, &object, cx).await;
        return Ok(failed("assignment"));
    }
    let read = read_text(&page, &object, cx).await?;
    if read["ok"].as_bool() != Some(true)
        || read["text"].as_bool() != Some(true)
        || read["bytes"].as_i64() != Some(TEXT.len() as i64)
        || read["size"].as_i64() != Some(TEXT.len() as i64)
    {
        release(&page, &object, cx).await;
        return Ok(failed(if read.get("exceptionDetails").is_some() {
            "renderer_read"
        } else {
            "text"
        }));
    }
    if eval(&page, context, files_other_script(), cx)
        .await?
        .as_i64()
        != Some(0)
    {
        release(&page, &object, cx).await;
        return Ok(failed("other"));
    }
    if page.file_document_id() != Some(document)
        || page.loads() != loads
        || page.address().as_str() != address
    {
        release(&page, &object, cx).await;
        return Ok(failed("document_changed"));
    }
    release(&page, &object, cx).await;
    Ok(json!({
        "status": "verified",
        "text": true,
        "bytes": TEXT.len(),
        "size": TEXT.len(),
        "staleRefused": true,
        "oldEmpty": true,
        "replacementEmpty": true,
        "otherInputEmpty": true,
        "sameDocument": true,
    }))
}

async fn lookup(page: &PanelPage, context: i64, cx: &AsyncApp) -> Result<Option<String>, String> {
    let seen = probe(
        page,
        "Runtime.evaluate",
        json!({
            "contextId": context,
            "expression": lookup_script(),
            "returnByValue": false,
            "silent": true,
            "userGesture": false,
        }),
        cx,
    )
    .await?;
    if seen.get("exceptionDetails").is_some() {
        return Ok(None);
    }
    Ok(seen["result"]["objectId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned))
}

async fn eval(
    page: &PanelPage,
    context: i64,
    expression: &str,
    cx: &AsyncApp,
) -> Result<Value, String> {
    let reply = probe(
        page,
        "Runtime.evaluate",
        json!({
            "contextId": context,
            "expression": expression,
            "returnByValue": true,
            "silent": true,
            "userGesture": false,
        }),
        cx,
    )
    .await?;
    if reply.get("exceptionDetails").is_some() {
        return Err("the fixture script threw".into());
    }
    Ok(reply["result"]["value"].clone())
}

async fn call(
    page: &PanelPage,
    object_id: &str,
    function: &str,
    await_promise: bool,
    cx: &AsyncApp,
) -> Result<Value, String> {
    probe(
        page,
        "Runtime.callFunctionOn",
        json!({
            "objectId": object_id,
            "functionDeclaration": function,
            "returnByValue": true,
            "awaitPromise": await_promise,
            "silent": true,
            "userGesture": false,
        }),
        cx,
    )
    .await
}

async fn revalidate(page: &PanelPage, object_id: &str, cx: &AsyncApp) -> Result<bool, String> {
    let reply = call(
        page,
        object_id,
        r#"function() {
            if (!(this instanceof HTMLInputElement) || this.type !== "file" || !this.multiple) {
                return { ok: false };
            }
            if (!this.isConnected || this.ownerDocument !== document) {
                return { ok: false };
            }
            if (this.disabled || !this.matches('input[type=file][aria-label="Fixture file"]')) {
                return { ok: false };
            }
            const rect = this.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return { ok: false };
            const x = rect.left + rect.width / 2;
            const y = rect.top + rect.height / 2;
            const hit = document.elementFromPoint(x, y);
            return { ok: hit === this || this.contains(hit) };
        }"#,
        false,
        cx,
    )
    .await?;
    Ok(reply.get("exceptionDetails").is_none()
        && reply["result"]["value"]["ok"].as_bool() == Some(true))
}

async fn read_text(page: &PanelPage, object_id: &str, cx: &AsyncApp) -> Result<Value, String> {
    let reply = call(
        page,
        object_id,
        r#"async function() {
            if (!this.isConnected || this.files.length !== 1) return { ok: false };
            const file = this.files[0];
            const text = await file.text();
            return {
                ok: true,
                text: text === "threadbear exact-file probe\n",
                bytes: text.length,
                size: file.size,
            };
        }"#,
        true,
        cx,
    )
    .await?;
    if reply.get("exceptionDetails").is_some() {
        return Ok(json!({"exceptionDetails": true}));
    }
    Ok(reply["result"]["value"].clone())
}

async fn set(page: &PanelPage, object_id: &str, path: &Path, cx: &AsyncApp) -> Result<(), String> {
    let path = path
        .to_str()
        .ok_or_else(|| "the scratch path is not UTF-8".to_owned())?;
    probe(
        page,
        "DOM.setFileInputFiles",
        json!({"objectId": object_id, "files": [path]}),
        cx,
    )
    .await
    .map(|_| ())
}

async fn release(page: &PanelPage, object_id: &str, cx: &AsyncApp) {
    let _ = probe(
        page,
        "Runtime.releaseObject",
        json!({"objectId": object_id}),
        cx,
    )
    .await;
}

async fn probe(
    page: &PanelPage,
    method: &str,
    params: Value,
    cx: &AsyncApp,
) -> Result<Value, String> {
    super::site_data::devtools_timeout(page, method, params, cx, TIMEOUT)
        .await
        .ok_or_else(|| "the page did not answer the fixture probe".to_owned())?
}

fn stage(cx: &mut AsyncApp) -> Result<Staged, String> {
    let scratch = std::env::var_os("WORKSPACE_SCRATCH")
        .and_then(|path| PathBuf::from(path).canonicalize().ok())
        .ok_or("file-probe needs a guarded scratch directory")?;
    let runtime_root = cx.update(|cx| -> Result<PathBuf, String> {
        let runtime = crate::web_runtime::runtime(cx).ok_or("the web runtime is unavailable")?;
        runtime
            .read(cx)
            .layout
            .as_ref()
            .map(|layout| layout.root.clone())
            .ok_or_else(|| "the web runtime has no temporary root".to_owned())
    })?;
    let root = runtime_root
        .canonicalize()
        .ok()
        .filter(|root| root.starts_with(&scratch))
        .ok_or("the web runtime is outside the guarded scratch")?
        .join("file-probe-fixture");
    private_file::dir(&root).map_err(|_| "the probe scratch is unavailable".to_owned())?;
    private_file::private_dir(&root).map_err(|_| "the probe scratch is not private".to_owned())?;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_nanos());
    let folder = root.join(format!("run-{}-{nanos:x}", std::process::id()));
    private_file::dir(&folder).map_err(|_| "the probe folder is unavailable".to_owned())?;
    private_file::private_dir(&folder).map_err(|_| "the probe folder is not private".to_owned())?;
    let path = folder.join("threadbear-probe.txt");
    if private_file::write(&path, TEXT).is_err() {
        let _ = std::fs::remove_dir(&folder);
        return Err("the probe file is unavailable".to_owned());
    }
    let stamp = private_file::FileStamp::of_path(&path)
        .map_err(|_| "the probe file could not be identified".to_owned())?;
    Ok(Staged {
        folder,
        path,
        stamp,
    })
}

fn refused(reason: &str) -> Value {
    json!({"status": "refused", "reason": reason})
}

fn failed(reason: &str) -> Value {
    json!({"status": "failed", "reason": reason})
}

fn lookup_script() -> &'static str {
    r#"(() => {
        const nodes = document.querySelectorAll('input[type=file][aria-label="Fixture file"]');
        if (nodes.length !== 1) return null;
        const input = nodes[0];
        if (!(input instanceof HTMLInputElement) || !input.multiple || !input.isConnected) {
            return null;
        }
        const rect = input.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return null;
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        const hit = document.elementFromPoint(x, y);
        if (hit !== input && !input.contains(hit)) return null;
        return input;
    })()"#
}

fn setup_script() -> &'static str {
    r#"(() => {
        const old = document.querySelector('input[type=file][aria-label="Fixture file"]');
        if (!old) return false;
        const replacement = old.cloneNode(true);
        old.replaceWith(replacement);
        const other = document.createElement("input");
        other.type = "file";
        other.multiple = true;
        other.setAttribute("aria-label", "Fixture file other");
        Object.assign(other.style, {
            position: "absolute", top: "120px", left: "50px", zIndex: "4",
        });
        document.body.prepend(other);
        return !old.isConnected && old.files.length === 0
            && replacement.files.length === 0
            && document.querySelectorAll('input[type=file][aria-label="Fixture file"]').length === 1;
    })()"#
}

fn files_other_script() -> &'static str {
    r#"(() => {
        const nodes = document.querySelectorAll('input[type=file][aria-label="Fixture file other"]');
        return nodes.length === 1 ? nodes[0].files.length : -1;
    })()"#
}
