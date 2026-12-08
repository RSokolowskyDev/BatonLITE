import type { ChatImage } from './types.ts';

export function parseChatImages(value: unknown): ChatImage[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 3) throw new Error('Attach at most 3 screenshots.');
  return value.map(item => {
    const { mimeType, data } = item ?? {};
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(mimeType) || typeof data !== 'string' ||
        !data || data.length > 4 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
      throw new Error('Use PNG, JPEG, or WebP screenshots up to 3 MiB each.');
    }
    const bytes = Buffer.from(data, 'base64');
    const valid = mimeType === 'image/png' ? bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
      : mimeType === 'image/jpeg' ? bytes.subarray(0, 3).toString('hex') === 'ffd8ff'
      : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
    if (!valid || bytes.toString('base64') !== data) throw new Error('Invalid screenshot data.');
    return { mimeType, data };
  });
}
