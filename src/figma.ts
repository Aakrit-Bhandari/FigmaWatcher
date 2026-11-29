import { config } from './config.js';
import { getToken } from './settings.js';

const API = 'https://api.figma.com';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface TrackedNode {
  id: string;
  name: string;
  page: string;
  type: string;
}

export function parseFigmaUrl(url: string): { fileKey: string } | null {
  const m = url.match(/figma\.com\/(?:file|design|proto|board)\/([A-Za-z0-9]+)/);
  return m ? { fileKey: m[1] } : null;
}

/** GET with retry on 429 (honours Retry-After) and 5xx. */
async function figmaGet<T>(pathAndQuery: string, attempt = 0): Promise<T> {
  const res = await fetch(API + pathAndQuery, { headers: { 'X-Figma-Token': getToken() } });

  if (res.status === 429 && attempt < 5) {
    const wait = Number(res.headers.get('retry-after')) || 2 ** attempt * 2;
    await sleep(wait * 1000);
    return figmaGet<T>(pathAndQuery, attempt + 1);
  }
  if (res.status >= 500 && attempt < 3) {
    await sleep(2 ** attempt * 1000);
    return figmaGet<T>(pathAndQuery, attempt + 1);
  }
  if (!res.ok) {
    throw new Error(`Figma API ${res.status} on ${pathAndQuery.split('?')[0]}: ${await res.text()}`);
  }
  return (await res.json()) as T;
}

export interface FigmaFile {
  name: string;
  version: string;
  lastModified: string;
  document: any;
}

/**
 * depth=6 reaches a frame placed on the page through nested sections and a group:
 * document -> page -> section -> section -> group -> frame.
 */
export function getFile(fileKey: string, depth = 6): Promise<FigmaFile> {
  return figmaGet<FigmaFile>(`/v1/files/${fileKey}?depth=${depth}`);
}

const EXPORTABLE = new Set(['FRAME', 'COMPONENT', 'COMPONENT_SET']);

const CONTAINER = new Set(['SECTION', 'GROUP']);

/**
 * Every frame, component and component set placed on a page, including ones nested
 * in sections. A frame inside another frame is part of that screen, so it is not
 * captured on its own.
 */
export function collectNodes(document: any, scope?: string[] | null): TrackedNode[] {
  const out: TrackedNode[] = [];
  const walk = (n: any, page: string) => {
    if (n.visible === false) return;
    if (EXPORTABLE.has(n.type)) {
      out.push({ id: n.id, name: n.name, page, type: n.type });
      return;
    }
    if (CONTAINER.has(n.type)) n.children?.forEach((c: any) => walk(c, page));
  };
  for (const page of document.children ?? []) {
    if (page.type !== 'CANVAS') continue;
    page.children?.forEach((c: any) => walk(c, page.name));
  }
  return scope?.length ? out.filter((n) => scope.includes(n.id)) : out;
}

const chunk = <T>(arr: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(arr.length / size) }, (_, i) => arr.slice(i * size, i * size + size));

/** Returns { nodeId: signedUrl | null }. null = Figma could not render that node. */
export async function getImageUrls(fileKey: string, ids: string[]): Promise<Record<string, string | null>> {
  const result: Record<string, string | null> = {};
  for (const batch of chunk(ids, 40)) {
    const q = new URLSearchParams({ ids: batch.join(','), format: 'png', scale: String(config.scale) });
    const r = await figmaGet<{ images: Record<string, string | null> }>(`/v1/images/${fileKey}?${q}`);
    Object.assign(result, r.images);
  }
  return result;
}

export async function downloadImage(url: string): Promise<Buffer> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url);
    if (res.ok) return Buffer.from(await res.arrayBuffer());
    if (attempt >= 3) throw new Error(`Image download failed: ${res.status}`);
    await sleep(1000 * 2 ** attempt);
  }
}

export async function getMe(token: string): Promise<{ handle?: string; email?: string }> {
  const res = await fetch(`${API}/v1/me`, { headers: { 'X-Figma-Token': token } });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(/scope/i.test(t)
      ? 'Token is missing a scope. Enable "Users: current_user:read" and "Files: file_content:read", then create the token again.'
      : `Figma rejected the token (${res.status})`);
  }
  return res.json() as any;
}
