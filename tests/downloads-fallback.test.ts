import { describe, it, expect, vi, afterEach } from 'vitest';
import { DiskFS } from '../core/fs/disk-fs';
import { FileWriter } from '../core/fs/writer';
import { DownloadsBackend, shouldUseDownloadsBackend } from '../core/fs/downloads-writer';
import { handleQzeWriteFile } from '../core/fs/qze-write';
import { base64ToBytes } from '../core/shared/utils';

describe('不支持 showDirectoryPicker 时的浏览器下载兜底（#119）', () => {
    const g = globalThis as unknown as { chrome?: unknown };
    const origChrome = g.chrome;

    afterEach(() => {
        g.chrome = origChrome;
        vi.restoreAllMocks();
    });

    it('shouldUseDownloadsBackend 在 Firefox 或缺少 showDirectoryPicker 的 Chromium 下均返回 true', () => {
        expect(shouldUseDownloadsBackend(true, true)).toBe(true);
        expect(shouldUseDownloadsBackend(true, false)).toBe(true);
        expect(shouldUseDownloadsBackend(false, false)).toBe(true);
        expect(shouldUseDownloadsBackend(false, true)).toBe(false);
    });

    it('FileWriter 挂载 DownloadsBackend 后，即使经 Chrome JSON Port 序列化也能无损写出文本与二进制', async () => {
        const receivedPayloads: Array<Record<string, unknown>> = [];
        const downloaded: Array<{ url: string; filename?: string }> = [];

        // 模拟 Chromium MV3：Port.postMessage 走 JSON 序列化 + Service Worker 无 URL.createObjectURL
        g.chrome = {
            runtime: {
                connect: vi.fn(() => {
                    let msgListener: ((resp: unknown) => void) | undefined;
                    return {
                        onMessage: { addListener: (fn: (resp: unknown) => void) => { msgListener = fn; } },
                        onDisconnect: { addListener: () => {} },
                        disconnect: () => {},
                        postMessage: (raw: unknown) => {
                            // 用 JSON 往返模拟 Chrome Port 序列化（ArrayBuffer 会被压成 {}）
                            const cloned = JSON.parse(JSON.stringify(raw)) as Record<string, unknown>;
                            receivedPayloads.push(cloned);
                            void handleQzeWriteFile(cloned, {
                                createObjectURL: undefined,
                                revokeObjectURL: undefined,
                                download: async (opts) => {
                                    downloaded.push({ url: opts.url, filename: opts.filename });
                                    return downloaded.length;
                                },
                                search: async ({ id }) => [{ id: id!, state: 'complete' } as chrome.downloads.DownloadItem],
                                pollIntervalMs: 1,
                            }).then((res) => msgListener?.(res));
                        },
                    };
                }),
            },
        };

        const disk = new DiskFS();
        const backend = new DownloadsBackend({ concurrency: 2 });
        const writer = new FileWriter(disk, 'QQ空间备份_12345', backend);

        expect(writer.diskEnabled).toBe(false);
        expect(writer.downloadsEnabled).toBe(true);
        expect(writer.writable).toBe(true);

        await writer.writeText('# 空间备份\n你好世界', 'index.md');
        await writer.writeJsonToJs('Messages', [{ tid: '1', content: '测试说说' }], 'Messages/json/messages.js');
        const bin = new Uint8Array([0x00, 0x89, 0x50, 0x4e, 0x47, 0xff]);
        await writer.writeFile(bin, 'Common/logo.png');

        expect(await writer.exists('index.md')).toBe(true);
        expect(await writer.exists('Messages/json/messages.js')).toBe(true);
        expect(await writer.exists('Common/logo.png')).toBe(true);
        expect(downloaded).toHaveLength(3);

        // 校验文本 data URL 内容还原
        const mdUrl = downloaded[0]!.url;
        expect(mdUrl.startsWith('data:application/octet-stream;base64,')).toBe(true);
        const mdText = new TextDecoder().decode(base64ToBytes(mdUrl.split(',')[1]!));
        expect(mdText).toBe('# 空间备份\n你好世界');
        expect(downloaded[0]!.filename).toBe('QQ空间备份_12345/index.md');

        // 校验二进制经 JSON port 后字节 100% 无损
        expect(receivedPayloads[2]!.encoding).toBe('base64');
        const pngUrl = downloaded[2]!.url;
        expect(pngUrl.startsWith('data:application/octet-stream;base64,')).toBe(true);
        expect(Array.from(base64ToBytes(pngUrl.split(',')[1]!))).toEqual([0x00, 0x89, 0x50, 0x4e, 0x47, 0xff]);
        expect(downloaded[2]!.filename).toBe('QQ空间备份_12345/Common/logo.png');
    });

    it('handleQzeWriteFile 在支持 URL.createObjectURL 时沿用 Blob URL 并在完成后 revoke', async () => {
        const createdBlobs: Blob[] = [];
        const revokedUrls: string[] = [];
        const downloadMock = vi.fn(async () => 42);
        const searchMock = vi.fn(async () => [{ id: 42, state: 'complete' } as chrome.downloads.DownloadItem]);

        const res = await handleQzeWriteFile(
            { cmd: 'write_file', path: 'QQ空间备份_1/Messages/2026.md', data: 'hello' },
            {
                createObjectURL: (blob) => {
                    createdBlobs.push(blob);
                    return 'blob:mock-1';
                },
                revokeObjectURL: (u) => {
                    revokedUrls.push(u);
                },
                download: downloadMock,
                search: searchMock,
                pollIntervalMs: 1,
            },
        );

        expect(res).toEqual({ ok: true });
        expect(createdBlobs).toHaveLength(1);
        expect(await createdBlobs[0]!.text()).toBe('hello');
        expect(downloadMock).toHaveBeenCalledWith({
            url: 'blob:mock-1',
            filename: 'QQ空间备份_1/Messages/2026.md',
            conflictAction: 'overwrite',
            saveAs: false,
        });
        expect(revokedUrls).toEqual(['blob:mock-1']);
    });

    it('handleQzeWriteFile 在支持 URL.createObjectURL 时正确解码 encoding=base64 并支持空内容与路径归一化', async () => {
        const createdBlobs: Blob[] = [];
        const downloadMock = vi.fn(async () => 7);
        const searchMock = vi.fn(async () => [{ id: 7, state: 'complete' } as chrome.downloads.DownloadItem]);

        const res1 = await handleQzeWriteFile(
            { cmd: 'write_file', path: '/QQ空间备份_1\\..\\Common/a:b?.bin', data: 'AAEC/w==', encoding: 'base64' },
            {
                createObjectURL: (blob) => {
                    createdBlobs.push(blob);
                    return 'blob:mock-bin';
                },
                revokeObjectURL: () => {},
                download: downloadMock,
                search: searchMock,
                pollIntervalMs: 1,
            },
        );
        expect(res1).toEqual({ ok: true });
        expect(Array.from(new Uint8Array(await createdBlobs[0]!.arrayBuffer()))).toEqual([0, 1, 2, 255]);
        expect(downloadMock).toHaveBeenLastCalledWith(expect.objectContaining({
            filename: 'QQ空间备份_1/_/Common/a_b_.bin',
        }));

        // 空文本在无 createObjectURL 的 MV3 SW 下也能正常写出
        const res2 = await handleQzeWriteFile(
            { cmd: 'write_file', path: 'QQ空间备份_1/empty.log', data: '' },
            {
                createObjectURL: undefined,
                revokeObjectURL: undefined,
                download: downloadMock,
                search: searchMock,
                pollIntervalMs: 1,
            },
        );
        expect(res2).toEqual({ ok: true });
        expect(downloadMock).toHaveBeenLastCalledWith(expect.objectContaining({
            url: 'data:application/octet-stream;base64,',
            filename: 'QQ空间备份_1/empty.log',
        }));
    });

    it('handleQzeWriteFile 在参数非法或下载中断时返回 ok: false 并正确清理', async () => {
        const revoked: string[] = [];
        const badRes = await handleQzeWriteFile(
            { cmd: 'write_file', path: '', data: 'x' },
            {
                download: vi.fn(),
                search: vi.fn(),
                pollIntervalMs: 1,
            },
        );
        expect(badRes.ok).toBe(false);

        const interruptedRes = await handleQzeWriteFile(
            { cmd: 'write_file', path: 'QQ空间备份_1/a.md', data: 'abc' },
            {
                createObjectURL: () => 'blob:mock-err',
                revokeObjectURL: (u) => { revoked.push(u); },
                download: async () => 99,
                search: async () => [{ id: 99, state: 'interrupted' } as chrome.downloads.DownloadItem],
                pollIntervalMs: 1,
            },
        );
        expect(interruptedRes.ok).toBe(false);
        expect(interruptedRes.error).toContain('interrupted');
        expect(revoked).toEqual(['blob:mock-err']);
    });
});
