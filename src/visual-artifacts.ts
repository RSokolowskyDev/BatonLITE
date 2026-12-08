import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parse, serialize, type DefaultTreeAdapterTypes } from 'parse5';
import type { ToolDefinition } from './types.ts';

const MAX_MARKUP_BYTES = 256 * 1024;
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export const RENDER_TOOL: ToolDefinition = {
  name: 'render_artifact',
  description: 'Embed HTML/SVG in chat, or redisplay an artifact from this session by ID. Static markup and CSS only (no author JavaScript or remote resources). Use a button with data-baton-message="text" for a chat-visible interaction.',
  parameters: {
    type: 'object',
    properties: {
      markup: { type: 'string', description: 'HTML or SVG markup (up to 256 KiB).' },
      title: { type: 'string', description: 'Short label for new artifacts.' },
      artifactId: { type: 'string', description: 'Only to redisplay an existing artifact; omit entirely when sending markup.' },
    },
  },
};

export interface ArtifactRef { id: string; title: string }
interface StoredArtifact extends ArtifactRef { markup: string }

function artifactPath(sessionDir: string, id: string): string {
  return path.join(sessionDir, 'artifacts', `${id}.json`);
}

export async function readArtifact(sessionDir: string, id: string): Promise<StoredArtifact | null> {
  if (!ID.test(id)) return null;
  try {
    const data = JSON.parse(await readFile(artifactPath(sessionDir, id), 'utf8'));
    return data?.id === id && typeof data.title === 'string' && typeof data.markup === 'string'
      && Buffer.byteLength(data.markup) <= MAX_MARKUP_BYTES ? data : null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

// Some providers (strict tool schemas) fill every property, sending blank strings
// or nulls for fields the model meant to omit. Treat those as absent.
function present(v: unknown): boolean {
  return v !== undefined && v !== null && !(typeof v === 'string' && !v.trim());
}

export async function resolveArtifact(sessionDir: string, rawArgs: Record<string, unknown>): Promise<ArtifactRef> {
  const args: Record<string, unknown> = {};
  for (const key of ['markup', 'title', 'artifactId']) if (present(rawArgs[key])) args[key] = rawArgs[key];
  if (args.artifactId !== undefined) {
    if (typeof args.artifactId !== 'string') throw new Error('artifactId must be a string.');
    if (args.markup !== undefined || args.title !== undefined) {
      throw new Error('Provide either artifactId alone (to redisplay an existing artifact) or markup with an optional title (to create one) - omit artifactId when sending markup.');
    }
    args.artifactId = args.artifactId.trim();
    const found = await readArtifact(sessionDir, args.artifactId);
    if (!found) throw new Error('Artifact not found in this session.');
    return { id: found.id, title: found.title };
  }
  if (typeof args.markup !== 'string' || !args.markup.trim() || Buffer.byteLength(args.markup) > MAX_MARKUP_BYTES) {
    throw new Error('Provide non-empty HTML/SVG markup up to 256 KiB.');
  }
  const title = typeof args.title === 'string' ? args.title.trim().slice(0, 120) : '';
  const ref = { id: randomUUID(), title: title || 'Visual artifact' };
  await mkdir(path.join(sessionDir, 'artifacts'), { recursive: true });
  await writeFile(artifactPath(sessionDir, ref.id), JSON.stringify({ ...ref, markup: args.markup }), { flag: 'wx' });
  return ref;
}

const HTML = 'http://www.w3.org/1999/xhtml';
const SVG = 'http://www.w3.org/2000/svg';
const words = (s: string) => new Set(s.split(' '));
const htmlTags = words('a abbr article aside b blockquote br button caption code col colgroup dd details div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img kbd li main mark ol p pre s section small span strong sub summary sup table tbody td th thead tfoot time tr u ul');
const svgTags = words('svg a circle clipPath defs desc ellipse g line linearGradient marker mask path pattern polygon polyline radialGradient rect stop symbol text textPath title tspan use');
const common = words('id class style title role tabindex');
const htmlAttrs = words('alt colspan height open rowspan scope start width');
const svgAttrs = words('viewBox preserveAspectRatio x y x1 x2 y1 y2 cx cy r rx ry fx fy fr d points width height transform fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin stroke-miterlimit stroke-dasharray stroke-dashoffset opacity display visibility font-family font-size font-weight text-anchor dominant-baseline dx dy offset stop-color stop-opacity gradientUnits gradientTransform patternUnits patternTransform patternContentUnits clip-path clip-rule clipPathUnits mask maskUnits maskContentUnits markerWidth markerHeight markerUnits refX refY orient marker-start marker-mid marker-end vector-effect');

function externalUrl(raw: string): string | null {
  if (raw.length > 2048) return null;
  try {
    const url = new URL(raw);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && url.href.length <= 2048
      ? url.href : null;
  } catch { return null; }
}

// Rebuild the parsed document from a small structural allowlist. In particular,
// nothing from the author can install code, a browsing context or a navigation.
function sanitize(markup: string): { body: string; css: string } {
  const doc = parse(markup, { scriptingEnabled: false });
  const html = doc.childNodes.find((n): n is DefaultTreeAdapterTypes.Element => n.nodeName === 'html');
  const css: string[] = [];
  function filter(nodes: DefaultTreeAdapterTypes.ChildNode[], depth: number): DefaultTreeAdapterTypes.ChildNode[] {
    if (depth > 64) return [];
    return nodes.flatMap((node): DefaultTreeAdapterTypes.ChildNode[] => {
      if (node.nodeName === '#text') return [node];
      if (!('tagName' in node)) return [];
      const { tagName, namespaceURI } = node;
      if (tagName === 'style' && (namespaceURI === HTML || namespaceURI === SVG)) {
        // Prevent SVG text (which decodes entities) from closing the raw HTML style element.
        css.push(node.childNodes.map(n => 'value' in n ? n.value : '').join('').replaceAll('<', '\\3c '));
        return [];
      }
      if (!(namespaceURI === HTML && htmlTags.has(tagName)) && !(namespaceURI === SVG && svgTags.has(tagName))) return [];
      const attrs = node.attrs.filter(a => !a.namespace && (
        common.has(a.name) || /^aria-[a-z-]+$/.test(a.name) ||
        (namespaceURI === HTML ? htmlAttrs.has(a.name) : svgAttrs.has(a.name))
      ));
      const get = (name: string) => node.attrs.find(a => !a.namespace && a.name === name)?.value ?? '';
      const href = get('href') || node.attrs.find(a => a.prefix === 'xlink' && a.name === 'href')?.value || '';
      if (tagName === 'a') {
        const target = externalUrl(href);
        if (target) {
          for (let i = attrs.length - 1; i >= 0; i--) {
            if (attrs[i]!.name === 'role' || attrs[i]!.name === 'tabindex') attrs.splice(i, 1);
          }
          attrs.push({ name: 'data-baton-link', value: target }, { name: 'role', value: 'link' }, { name: 'tabindex', value: '0' });
        }
      }
      if (tagName === 'button' && namespaceURI === HTML) {
        const value = get('data-baton-message').trim();
        if (value && value.length <= 512) attrs.push({ name: 'data-baton-message', value });
      }
      if (tagName === 'use' && namespaceURI === SVG && /^#[\w.-]+$/.test(href)) {
        attrs.push({ name: 'href', value: href });
      }
      if (tagName === 'img' && namespaceURI === HTML && /^data:image\/(?:png|gif|jpeg|webp);base64,[a-z0-9+/=]+$/i.test(get('src'))) {
        attrs.push({ name: 'src', value: get('src') });
      }
      return [{ ...node, attrs, childNodes: filter(node.childNodes, depth + 1) }];
    });
  }
  const head = html?.childNodes.find((node): node is DefaultTreeAdapterTypes.Element => node.nodeName === 'head');
  const body = html?.childNodes.find((node): node is DefaultTreeAdapterTypes.Element => node.nodeName === 'body');
  filter(head?.childNodes ?? [], 0);
  const nodes = filter(body?.childNodes ?? [], 0);
  return { body: serialize({ nodeName: '#document-fragment', childNodes: nodes }), css: css.join('\n') };
}

const BRIDGE = `(() => {
  function send(event) {
    if (!event.isTrusted || !(event.target instanceof Element)) return;
    const control = event.target.closest('button[data-baton-message], a[data-baton-link]');
    if (!control || (event.type === 'keydown' && (event.key !== 'Enter' || control.localName !== 'a'))) return;
    const link = control.getAttribute('data-baton-link');
    parent.postMessage({ type: link ? 'baton-artifact-link' : 'baton-artifact-message', value: link || control.getAttribute('data-baton-message') }, location.origin);
  }
  addEventListener('click', send);
  addEventListener('keydown', send);
})();`;

export function artifactDocument(markup: string): { csp: string; html: string } {
  const nonce = randomUUID();
  const safe = sanitize(markup);
  const csp = `sandbox allow-scripts; default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`;
  return {
    csp,
    html: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:12px;font:16px system-ui}svg{max-width:100%}a[data-baton-link]{cursor:pointer;text-decoration:underline;color:#1454a5}\n${safe.css}</style></head><body>${safe.body}<script nonce="${nonce}">${BRIDGE}</script></body></html>`,
  };
}
