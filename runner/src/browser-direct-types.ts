// The wire shapes of Browser commands and results, written out by hand and
// kept free of every package import (even zod, even for types) so the
// features typecheck needn't resolve the runner's packages — the same rule
// as WatchView in protocol.ts. browser-direct.ts's zod schemas validate
// these commands at runtime, and a compile-time check there pins the schema
// types to these, so the two can't drift apart.

export type BrowserPointerKind = 'click' | 'hover' | 'wheel';
export type BrowserPointerModifiers = ('alt' | 'control' | 'meta' | 'shift')[];

export type BrowserElementInspection =
  | { operation: 'tree'; scopeRef?: string; frameRef?: string; depth?: number; openShadow?: boolean }
  | { operation: 'locate'; scopeRef?: string; depth?: number; openShadow?: boolean; role?: string; name?: string }
  | {
      operation: 'get'; ref: string; openShadow?: boolean;
      what: 'role' | 'name' | 'text' | 'value' | 'tag' | 'type' | 'box' | 'attr' | 'checked' | 'selected' |
        'expanded' | 'enabled' | 'visible' | 'editable' | 'readonly' | 'focused' | 'inviewport';
      attribute?: string;
    }
  | {
      operation: 'is'; ref: string; openShadow?: boolean;
      what: 'attached' | 'detached' | 'visible' | 'hidden' | 'enabled' | 'disabled' | 'checked' | 'unchecked' |
        'selected' | 'expanded' | 'collapsed' | 'editable' | 'readonly' | 'focused' | 'inviewport' | 'empty' | 'private' | 'open-shadow';
    }
  | { operation: 'frames' };

export type BrowserHistoryOperation = 'back' | 'forward' | 'reload' | 'reload_without_cache' | 'stop';
export type BrowserWaitCondition = 'ready' | 'url' | 'text' | 'element';

export type BrowserEnvironmentSetting =
  | { setting: 'viewport'; width: number; height: number; deviceScaleFactor?: number; mobile?: boolean; touch?: boolean }
  | { setting: 'reset_viewport' }
  | { setting: 'preset'; preset: 'mobile-s' | 'mobile-m' | 'mobile-l' | 'tablet' | 'laptop' | 'laptop-l' | 'desktop' }
  | { setting: 'media'; color_scheme?: 'light' | 'dark' | 'system'; reduced_motion?: 'reduce' | 'no-preference' | 'system' }
  | { setting: 'offline'; offline: boolean }
  | { setting: 'geolocation'; latitude: number; longitude: number; accuracy?: number }
  | { setting: 'reset_geolocation' }
  | { setting: 'zoom'; factor: number }
  | { setting: 'reset_zoom' };

export type BrowserCaptureFormat = 'png' | 'jpeg';
export type BrowserCaptureClip = { x: number; y: number; width: number; height: number };

export type BrowserDownloadMediaType =
  | 'application/octet-stream' | 'application/pdf' | 'application/zip' | 'application/gzip'
  | 'application/json' | 'application/xml' | 'text/plain' | 'text/csv' | 'text/xml'
  | 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
  | 'application/vnd.ms-excel'
  | 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  | 'application/msword'
  | 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  | 'application/vnd.apple.pages' | 'application/vnd.apple.numbers' | 'application/vnd.apple.keynote';

export type BrowserReadCommand =
  | { action: 'profiles' }
  | { action: 'list' }
  | { action: 'dev_servers' }
  | { action: 'snapshot'; tab: string }
  | { action: 'observe'; tab: string }
  | { action: 'inspect_elements'; tab: string; options: BrowserElementInspection }
  | { action: 'diagnostics'; tab: string }
  | { action: 'download_status'; tab: string; download: string }
  | { action: 'dialog'; tab: string }
  | { action: 'wait'; tab: string; condition: BrowserWaitCondition; query?: string; timeoutMs?: number }
  | { action: 'screenshot'; tab: string }
  | { action: 'capture'; tab: string; format: BrowserCaptureFormat; clip?: BrowserCaptureClip }
  | { action: 'capture_full_page'; tab: string }
  | { action: 'artifact'; id: string };

export type BrowserActCommand =
  | { action: 'open'; url: string; isolated?: true; profileId?: string }
  | { action: 'create_profile'; label: string }
  | { action: 'open_dev_server'; serverId: string }
  | { action: 'environment'; tab: string; setting: BrowserEnvironmentSetting }
  | {
      action: 'native_pointer'; tab: string; kind: BrowserPointerKind;
      ref?: string; x?: number; y?: number;
      button?: 'left'; count?: number;
      modifiers?: BrowserPointerModifiers;
      deltaX?: number; deltaY?: number;
    }
  | { action: 'insert_text'; tab: string; ref: string; text: string }
  | { action: 'file_offer'; tab: string; ref: string }
  | { action: 'download'; tab: string; ref: string }
  | { action: 'download_save'; tab: string; download: string; artifact: string; save: true }
  | { action: 'download_cancel'; tab: string; download: string }
  | { action: 'capture'; tab: string; format: BrowserCaptureFormat; clip?: BrowserCaptureClip; save: true }
  | { action: 'capture_full_page'; tab: string; save: true }
  | { action: 'capture_pdf'; tab: string; save: true }
  | { action: 'navigate'; tab: string; url: string }
  | { action: 'history'; tab: string; operation: BrowserHistoryOperation }
  | { action: 'click'; tab: string; ref: string }
  | { action: 'fill'; tab: string; ref: string; text: string }
  | { action: 'scroll'; tab: string; pixels: number }
  | { action: 'select'; tab: string; ref: string; values: string[] }
  | { action: 'set_checked'; tab: string; ref: string; checked: boolean }
  | { action: 'clear'; tab: string; ref: string }
  | { action: 'scroll_into_view'; tab: string; ref: string }
  | { action: 'scroll_container'; tab: string; ref: string; x: number; y: number }
  | { action: 'highlight'; tab: string; ref: string }
  | { action: 'clear_highlights'; tab: string }
  | { action: 'answer_dialog'; tab: string; dialogId: string; accepted: boolean; text?: string }
  | { action: 'handoff'; tab: string };

export type BrowserCommand = BrowserReadCommand | BrowserActCommand;

export type BrowserCapturedImageData = {
  data: string;
  mimeType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
};

export type BrowserCapturedPdf = {
  data: string;
  mimeType: 'application/pdf';
  bytes: number;
  pages: number;
};

export type BrowserImageSave =
  | { status: 'saved'; artifact: { id: string; mediaType: 'image/png' | 'image/jpeg'; width: number; height: number; bytes: number } }
  | { status: 'not_saved'; reason: string };

export type BrowserPdfSave =
  | { status: 'saved'; artifact: { id: string; mediaType: 'application/pdf'; bytes: number; pages: number } }
  | { status: 'not_saved'; reason: string };

export type BrowserDownloadSave =
  | { status: 'saved'; artifact: { id: string; mediaType: BrowserDownloadMediaType; bytes: number; name: string } }
  | { status: 'not_saved'; reason: string };

export type BrowserSaved = BrowserImageSave | BrowserPdfSave;

export type BrowserResult = {
  status: 'done' | 'not_executed' | 'outcome_unknown';
  reason?: string;
  png?: string;
  image?: BrowserCapturedImageData;
  pdf?: BrowserCapturedPdf;
  saved?: BrowserSaved;
} & Record<string, unknown>;
