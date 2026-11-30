// AV authorization status and the one explicit OS request for SEC-04's
// Browser media bar.
//
// The project already has the exact framework call in
// `desktop/vendor/gpui-component/src/speech/system/macos.rs:121-129`:
//
//     AVCaptureDevice::authorizationStatusForMediaType(AVMediaTypeAudio)
//
// That module is behind `gpui-component`'s `speech` feature. The desktop app
// does not enable it: `desktop/gpui/Cargo.toml` asks `gpui-kit` only for
// `syntect`, and the target `desktop/Cargo.lock` has no `objc2-av-foundation`
// or `objc2-speech`. The module is therefore not compiled into this app. The
// Mac bundle's Info.plist (`desktop/scripts/make-bundle.sh:62-96`) also has no
// `NSCameraUsageDescription` or `NSMicrophoneUsageDescription`, so asking for
// access would terminate the process instead of showing a prompt.
//
// Status is read through the already-compiled `objc2` runtime, using the two
// framework media-type constants and the four AVAuthorizationStatus values.
// The main app and every CEF helper Info.plist now carry the two usage
// descriptions, so the one request below is supported by this bundle. It is
// called only after the person chose Allow for a selected Browser page; it is
// never called on page load, an agent action, or a fixture. If the class,
// framework or value is unavailable, the result is `Unavailable`, which is
// never success.
//
// A signed fixture may inject `OsMedia` statuses at the last answer seam. It
// must not call `request` through this module.
#![cfg(target_os = "macos")]

use futures::channel::oneshot;
use objc2::runtime::{AnyClass, AnyObject};
use objc2_foundation::NSString;
use std::ffi::c_void;
use std::os::raw::c_int;
use threadbear_web::{MediaPermissions, OsAuthorization, OsMedia, PermissionView};

// The framework's two documented media-type constants and the class whose
// status method this module reads. This is a read-only framework link, not a
// permission request.
#[link(name = "AVFoundation", kind = "framework")]
extern "C" {
    #[link_name = "AVMediaTypeVideo"]
    static MEDIA_TYPE_VIDEO: *const AnyObject;
    #[link_name = "AVMediaTypeAudio"]
    static MEDIA_TYPE_AUDIO: *const AnyObject;
    /// Composer media: one requested device, after the person explicitly
    /// chose Allow. `native/composer_media.m` calls the answer once on the
    /// main queue.
    fn tb_request_media_access(
        video: c_int,
        answer: extern "C" fn(*mut c_void, c_int),
        context: *mut c_void,
    );
}

/// Read the existing status for the requested media devices. Camera and
/// microphone are queried independently; no request or prompt is possible
/// here.
pub(crate) fn status_for(request: &PermissionView) -> OsMedia {
    let Some(media) = request.media else {
        return OsMedia::not_required();
    };
    let bits = media.bits();
    let camera = if bits & MediaPermissions::VIDEO.bits() != 0 {
        authorization(true)
    } else {
        OsAuthorization::NotRequired
    };
    let microphone = if bits & MediaPermissions::AUDIO.bits() != 0 {
        authorization(false)
    } else {
        OsAuthorization::NotRequired
    };
    OsMedia { camera, microphone }
}

/// The one OS request, started only after the person's explicit Allow for a
/// selected Browser page. The caller revalidates page, origin, document,
/// profile and selection before using the answer.
pub(crate) async fn request(video: bool) -> OsAuthorization {
    let (sender, receiver) = oneshot::channel();
    let context = Box::into_raw(Box::new(sender)).cast::<c_void>();
    // SAFETY: `native/composer_media.m` owns the one call and invokes the
    // answer on the main queue; `context` is the Box allocated above.
    unsafe { tb_request_media_access(if video { 1 } else { 0 }, permission_answer, context) };
    match receiver.await {
        Ok(true) => OsAuthorization::Authorized,
        Ok(false) => OsAuthorization::Denied,
        Err(_) => OsAuthorization::Unavailable,
    }
}

extern "C" fn permission_answer(context: *mut c_void, granted: c_int) {
    if context.is_null() {
        return;
    }
    // SAFETY: `request` allocated exactly one Sender and the native call
    // invokes this callback once with that pointer.
    let sender = unsafe { Box::from_raw(context.cast::<oneshot::Sender<bool>>()) };
    let _ = sender.send(granted == 1);
}

fn authorization(video: bool) -> OsAuthorization {
    let Some(class) = AnyClass::get(c"AVCaptureDevice") else {
        return OsAuthorization::Unavailable;
    };
    // SAFETY: the framework's media-type constant is a non-null `NSString`.
    let pointer = unsafe {
        if video {
            MEDIA_TYPE_VIDEO
        } else {
            MEDIA_TYPE_AUDIO
        }
    };
    if pointer.is_null() {
        return OsAuthorization::Unavailable;
    }
    // SAFETY: the exported constant is an `NSString` for the media type; the
    // class method accepts exactly these constants. Reading status never
    // prompts and has no device side effect.
    let media_type = unsafe { &*(pointer as *const NSString) };
    // SAFETY: AVCaptureDevice declares this class method with an NSString
    // argument and an NSInteger return value. media_type is a live constant.
    let raw: isize =
        unsafe { objc2::msg_send![class, authorizationStatusForMediaType: media_type] };
    status(raw)
}

fn status(raw: isize) -> OsAuthorization {
    match raw {
        0 => OsAuthorization::NotDetermined,
        1 => OsAuthorization::Restricted,
        2 => OsAuthorization::Denied,
        3 => OsAuthorization::Authorized,
        _ => OsAuthorization::Unavailable,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn av_authorization_status_mapping_fails_closed() {
        assert_eq!(status(0), OsAuthorization::NotDetermined);
        assert_eq!(status(1), OsAuthorization::Restricted);
        assert_eq!(status(2), OsAuthorization::Denied);
        assert_eq!(status(3), OsAuthorization::Authorized);
        assert_eq!(status(-1), OsAuthorization::Unavailable);
        assert_eq!(status(4), OsAuthorization::Unavailable);
    }
}
