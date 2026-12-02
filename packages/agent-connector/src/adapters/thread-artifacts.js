'use strict';

/**
 * Fork-only: the tmux runtime's delivery of files a thread reply links to.
 * Starts from upstream's response-artifacts.js (left unchanged there) and
 * adds allowed folders (`roots`), wider `types` / `maxBytes`, `codePaths`
 * (full paths in inline code), and folder matching by file identity.
 * scripts/tmux-upstream-check.js reports when upstream's original changes.
 */
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath } = require('node:url');

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_ARTIFACTS = 5;

// What a final answer's local links may deliver by default: documents.
const DOCUMENT_TYPES = {
  '.html': 'text/html', '.htm': 'text/html',
  '.md': 'text/markdown', '.markdown': 'text/markdown',
};

function typeFor(filename, types) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  return Object.prototype.hasOwnProperty.call(types, ext) ? types[ext] : null;
}

/**
 * Where `real` sits below `root` (path segments), or null when it is not
 * inside. Compared by file identity, not by spelling, so a link that spells a
 * folder in another case on a case-insensitive disk still matches.
 */
async function segmentsBelow(root, real) {
  const direct = path.relative(root, real);
  if (direct && !direct.startsWith('..' + path.sep) && direct !== '..' && !path.isAbsolute(direct)) return direct.split(path.sep);
  let target;
  try { target = await fs.stat(root); } catch { return null; }
  const parts = [];
  let dir = real;
  for (;;) {
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    parts.unshift(path.basename(dir));
    dir = parent;
    try {
      const st = await fs.stat(dir);
      if (st.dev === target.dev && st.ino === target.ino) return parts;
    } catch { return null; }
  }
}

// Only explicit document links in the final answer are delivery candidates
// (with `codePaths`, also a full path written as inline code, e.g.
// `/Users/me/thread/paper.pdf`). Never scan a directory, code block, or the
// agent's intermediate tool output.
function localDocumentLinks(content, types = DOCUMENT_TYPES, { codePaths = false } = {}) {
  const text = String(content || '').replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, '');
  const links = [];
  const pattern = /(?<!!)\[[^\]\n]+\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+"[^"]*")?\s*\)/g;
  for (const match of text.matchAll(pattern)) {
    const href = match[1] || match[2];
    if (/^(?:https?:|data:|javascript:|\/\/)/i.test(href)) continue;
    try {
      let filename = href.startsWith('file:') ? fileURLToPath(href) : decodeURIComponent(href);
      filename = filename.replace(/#.*$/, '').replace(/:(\d+)(?::\d+)?$/, '');
      if (!typeFor(filename, types)) continue;
      if (/^[a-z][a-z\d+.-]*:/i.test(filename) && !path.isAbsolute(filename)) continue;
      if (!links.some(link => link.path === filename)) links.push({ href, path: filename });
    } catch { /* Malformed URLs are ordinary prose, not file reads. */ }
    if (links.length >= MAX_ARTIFACTS) break;
  }
  if (codePaths) {
    for (const match of text.matchAll(/(?<!`)`([^`\n]+)`(?!`)/g)) {
      if (links.length >= MAX_ARTIFACTS) break;
      const raw = match[1].trim();
      if (!/^(?:\/|~\/)/.test(raw)) continue;
      const filename = raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
      if (!typeFor(filename, types)) continue;
      if (!links.some(link => link.path === filename)) links.push({ href: match[0], path: filename, code: true });
    }
  }
  return links;
}

/**
 * Deliver explicitly linked local outputs with the same access scope as the
 * reply. A link is delivered only when its file lies inside one of the
 * allowed folders: `workingDir`, or `roots` when given (first match wins).
 * `types` (extension -> MIME type) and `maxBytes` widen what is delivered,
 * and `codePaths` also takes full paths written as inline code; the
 * defaults are HTML / Markdown documents up to 5 MB, explicit links only.
 */
async function publishResponseArtifacts({ content, workingDir, roots, types = DOCUMENT_TYPES, maxBytes = MAX_BYTES, codePaths = false, upload, onError = () => {} }) {
  const attachments = [];
  let updated = content;
  const realRoots = [];
  for (const dir of (roots && roots.length ? roots : [workingDir])) {
    if (!dir) continue;
    try { realRoots.push(await fs.realpath(dir)); } catch { /* a missing folder holds nothing */ }
  }
  if (!realRoots.length) return { content, attachments };
  const seen = new Set();
  for (const link of localDocumentLinks(content, types, { codePaths })) {
    try {
      let real = null;
      let parts = null;
      for (const root of realRoots) {
        try { real = await fs.realpath(path.resolve(root, link.path)); } catch { continue; }
        parts = await segmentsBelow(root, real);
        if (parts) break;
      }
      if (!real) {
        if (link.code) continue;   // a path in passing, not a promised file
        throw new Error(`not found: ${link.path}`);
      }
      if (!parts || !parts.length || parts.some(part => part.startsWith('.'))) continue;
      if (seen.has(real)) continue;
      seen.add(real);
      const handle = await fs.open(real, 'r');
      let bytes;
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > maxBytes) continue;
        const buffer = Buffer.alloc(maxBytes + 1);
        let count = 0;
        while (count < buffer.length) {
          const result = await handle.read(buffer, count, buffer.length - count, count);
          if (!result.bytesRead) break;
          count += result.bytesRead;
        }
        if (count > maxBytes) continue;
        bytes = buffer.subarray(0, count);
      } finally { await handle.close(); }
      const contentType = typeFor(real, types);
      if (!contentType) continue;
      const relative = parts.join('/');
      const result = await upload(relative, bytes.toString('base64'), contentType);
      const id = result.id || result.file_id;
      if (!id) continue;
      attachments.push({ file_id: id, filename: result.filename || relative, content_type: contentType, size: bytes.length });
      // File IDs make repeated filenames unambiguous and avoid exposing device paths.
      const fileLink = `/v1/files/${encodeURIComponent(id)}`;
      // A path written as inline code becomes a link named after the file.
      updated = updated.split(link.href).join(link.code ? `[${parts[parts.length - 1]}](${fileLink})` : fileLink);
    } catch (error) { onError(error); }
  }
  return { content: updated, attachments };
}
module.exports = { publishResponseArtifacts, localDocumentLinks, MAX_BYTES, DOCUMENT_TYPES };
