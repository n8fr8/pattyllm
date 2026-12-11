// Extracts plain text from txt/md, PDF, and EPUB files.
// All parsing happens in-browser with bundled deps — no network calls.

export type ExtractResult = {
  text: string;
  sourceLabel: string;
};

const TEXT_EXTS = ['.txt', '.md', '.markdown', '.log', '.csv', '.json', '.xml', '.html', '.htm'];

export async function extractFile(file: File): Promise<ExtractResult> {
  const name = file.name;
  const lower = name.toLowerCase();
  const sourceLabel = name;

  if (lower.endsWith('.pdf') || file.type === 'application/pdf') {
    return { text: await extractPdf(file), sourceLabel };
  }
  if (lower.endsWith('.epub') || file.type === 'application/epub+zip') {
    return { text: await extractEpub(file), sourceLabel };
  }
  if (TEXT_EXTS.some((ext) => lower.endsWith(ext)) || file.type.startsWith('text/')) {
    return { text: await file.text(), sourceLabel };
  }
  throw new Error(`Unsupported file type: ${file.type || lower}`);
}

async function extractPdf(file: File): Promise<string> {
  const pdfjs = await import('pdfjs-dist');
  const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

  const buf = await file.arrayBuffer();
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf) }).promise;
  const pages: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    const items = content.items as Array<{ str?: string; hasEOL?: boolean }>;
    let pageText = '';
    for (const item of items) {
      if (item.str) pageText += item.str;
      if (item.hasEOL) pageText += '\n';
      else pageText += ' ';
    }
    pages.push(pageText.trim());
  }
  await doc.destroy();
  return pages.filter(Boolean).join('\n\n');
}

async function extractEpub(file: File): Promise<string> {
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(file);

  const containerEntry = zip.file('META-INF/container.xml');
  if (!containerEntry) throw new Error('invalid epub: no META-INF/container.xml');
  const containerXml = await containerEntry.async('text');

  const parser = new DOMParser();
  const containerDoc = parser.parseFromString(containerXml, 'application/xml');
  const opfPath = containerDoc.querySelector('rootfile')?.getAttribute('full-path');
  if (!opfPath) throw new Error('invalid epub: no rootfile in container.xml');

  const opfEntry = zip.file(opfPath);
  if (!opfEntry) throw new Error(`invalid epub: cannot find ${opfPath}`);
  const opfDoc = parser.parseFromString(await opfEntry.async('text'), 'application/xml');

  const manifest = new Map<string, string>();
  for (const item of Array.from(opfDoc.querySelectorAll('manifest > item'))) {
    const id = item.getAttribute('id');
    const href = item.getAttribute('href');
    const mediaType = item.getAttribute('media-type') || '';
    if (!id || !href) continue;
    if (mediaType.includes('html') || mediaType.includes('xml')) {
      manifest.set(id, href);
    }
  }

  const spineHrefs: string[] = [];
  for (const ref of Array.from(opfDoc.querySelectorAll('spine > itemref'))) {
    const idref = ref.getAttribute('idref');
    if (idref && manifest.has(idref)) spineHrefs.push(manifest.get(idref)!);
  }

  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  const parts: string[] = [];
  for (const href of spineHrefs) {
    const cleanHref = href.split('#')[0];
    // Manifest hrefs are URLs, so file names with spaces or non-ASCII
    // characters are percent-encoded ("Chapter%201.xhtml"), while the zip
    // entry uses the plain name. Try the decoded path first, then the raw one.
    const entry =
      zip.file(normalizeEpubPath(opfDir + decodeHref(cleanHref))) ??
      zip.file(normalizeEpubPath(opfDir + cleanHref));
    if (!entry) continue;
    const html = await entry.async('text');
    const htmlDoc = parser.parseFromString(html, 'application/xhtml+xml');
    // Drop script/style nodes so their content doesn't leak into the text.
    for (const node of Array.from(htmlDoc.querySelectorAll('script, style'))) {
      node.remove();
    }
    const text = (htmlDoc.body?.textContent ?? htmlDoc.documentElement.textContent ?? '').trim();
    if (text) parts.push(text.replace(/\s+\n/g, '\n').replace(/\n{3,}/g, '\n\n'));
  }
  return parts.join('\n\n');
}

function decodeHref(href: string): string {
  try {
    return decodeURIComponent(href);
  } catch {
    return href; // malformed escape such as a bare "%": use the href as is
  }
}

function normalizeEpubPath(path: string): string {
  const segments: string[] = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') segments.pop();
    else segments.push(part);
  }
  return segments.join('/');
}
