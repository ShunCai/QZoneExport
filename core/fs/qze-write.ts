/**
 * `qze-write` 通道核心写盘逻辑（background 侧）。
 *
 * 将 content script 经 `chrome.runtime.connect({ name: 'qze-write' })` 发来的
 * 文案/查看器/二进制数据通过 `chrome.downloads.download` 落盘到下载目录。
 *
 * 兼容双运行环境：
 *  - 支持 `URL.createObjectURL`（如 Firefox Event Page）：沿用 Blob URL + 写完 revokeObjectURL，
 *    避免 base64 膨胀。
 *  - 无 `URL.createObjectURL`（如 Chromium MV3 Service Worker）：自动回退为 `data:` URL（Base64），
 *    解决 Chromium 禁用 `showDirectoryPicker` 时触发 `TypeError: URL.createObjectURL is not a function`（#119）。
 */

import { base64ToBytes, bytesToBase64 } from '../shared/utils';

export interface QzeWriteRequest {
    cmd?: unknown;
    path?: unknown;
    data?: unknown;
    encoding?: unknown;
}

export interface QzeWriteResult {
    ok: boolean;
    error?: string;
}

export interface QzeWriteDeps {
    download: (opts: chrome.downloads.DownloadOptions) => Promise<number>;
    search: (query: chrome.downloads.DownloadQuery) => Promise<chrome.downloads.DownloadItem[]>;
    createObjectURL?: (blob: Blob) => string;
    revokeObjectURL?: (url: string) => void;
    normalizePath?: (path: string) => string;
    pollIntervalMs?: number;
    timeoutMs?: number;
}

/** 规整为 `chrome.downloads` 可接受的相对路径（去除前导斜杠、非法字符与路径回溯） */
export function normalizeQzeWritePath(name: string): string {
    const parts = String(name || '')
        .replace(/\\/g, '/')
        .split('/')
        // 控制字符（\u0000-\u001f）为有意清洗项
        // eslint-disable-next-line no-control-regex
        .map((seg) => seg.replace(/[<>:"|?*\u0000-\u001f]/g, '_').replace(/^\.+$/, '_').replace(/[. ]+$/, '').trim())
        .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
    return parts.join('/');
}

/**
 * 处理一条 `write_file` 请求并通过 `chrome.downloads.download` 落盘。
 */
export async function handleQzeWriteFile(
    msg: QzeWriteRequest | null | undefined,
    deps: QzeWriteDeps,
): Promise<QzeWriteResult> {
    if (!msg || msg.cmd !== 'write_file') {
        return { ok: false, error: '无效的 write_file 参数' };
    }
    const rawPath = typeof msg.path === 'string' && msg.path ? msg.path : '';
    const normalize = deps.normalizePath ?? normalizeQzeWritePath;
    const safePath = normalize(rawPath);
    const data = msg.data;
    const isBase64 = msg.encoding === 'base64';

    if (
        !safePath ||
        (typeof data !== 'string' && !(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data))
    ) {
        return { ok: false, error: '无效的 write_file 参数' };
    }

    const createObjectURL = deps.createObjectURL;
    const revokeObjectURL = deps.revokeObjectURL;
    const canUseObjectURL = typeof createObjectURL === 'function';

    let url: string;
    let needsRevoke = false;

    if (canUseObjectURL) {
        let bytes: Uint8Array;
        if (typeof data === 'string') {
            bytes = isBase64 ? base64ToBytes(data) : new TextEncoder().encode(data);
        } else if (data instanceof ArrayBuffer) {
            bytes = new Uint8Array(data);
        } else {
            bytes = new Uint8Array(
                (data as ArrayBufferView).buffer,
                (data as ArrayBufferView).byteOffset,
                (data as ArrayBufferView).byteLength,
            );
        }
        // slice 转成精确范围 ArrayBuffer（BlobPart 要求 ArrayBuffer）
        const blob = new Blob(
            [bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer],
            { type: 'application/octet-stream' },
        );
        url = createObjectURL(blob);
        needsRevoke = true;
    } else {
        let b64: string;
        if (typeof data === 'string') {
            b64 = isBase64 ? data : bytesToBase64(new TextEncoder().encode(data));
        } else if (data instanceof ArrayBuffer) {
            b64 = bytesToBase64(new Uint8Array(data));
        } else {
            const view = data as ArrayBufferView;
            b64 = bytesToBase64(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
        }
        url = `data:application/octet-stream;base64,${b64}`;
    }

    const pollIntervalMs = deps.pollIntervalMs ?? 300;
    const timeoutMs = deps.timeoutMs ?? 30_000;

    try {
        const id = await deps.download({
            url,
            filename: safePath,
            conflictAction: 'overwrite',
            saveAs: false,
        });
        const state = await new Promise<string>((resolve) => {
            const t0 = Date.now();
            const timer = setInterval(async () => {
                const items = await deps.search({ id }).catch(() => []);
                const it = items && items[0];
                if (!it) {
                    clearInterval(timer);
                    resolve('missing');
                    return;
                }
                if (it.state === 'complete' || it.state === 'interrupted' || Date.now() - t0 > timeoutMs) {
                    clearInterval(timer);
                    resolve(it.state);
                }
            }, pollIntervalMs);
        });
        if (state === 'complete') return { ok: true };
        return { ok: false, error: '下载未完成: ' + state + ' (' + safePath + ')' };
    } finally {
        if (needsRevoke && typeof revokeObjectURL === 'function') {
            try { revokeObjectURL(url); } catch { /* ignore */ }
        }
    }
}
